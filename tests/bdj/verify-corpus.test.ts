/*
 * Original code for Seikou: the verifier's corpus against HotSpot (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md,
 * section 8). The committed class files are what scripts/make-verify-corpus.ts generates, HotSpot's recorded verdicts
 * (tools/bdj-classlib/oracle.sh) cover every case, and they were recorded for these very bytes. Written from the Java
 * Virtual Machine Specification, Java SE 8; HotSpot is only a black box whose answers are recorded.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { casesJson, verifyCorpus, type VerifyCase } from '../../scripts/make-verify-corpus';
import { classHash } from '../../tools/bdj-library/classes';

const dir = fileURLToPath(new URL('./verify/', import.meta.url));
const read = (rel: string): string => readFileSync(dir + rel, 'utf8');
const VERDICTS = new Set(['accept', 'java.lang.VerifyError', 'java.lang.NoClassDefFoundError', 'java.lang.ClassFormatError', 'java.lang.IllegalAccessError', 'java.lang.IncompatibleClassChangeError', 'java.lang.LinkageError']);

describe('the verifier corpus', () => {
  const corpus = verifyCorpus();

  it('is committed as the script generates it, byte for byte', () => {
    expect(read('cases.json')).toBe(casesJson(corpus.cases));
    const committed = readdirSync(dir + 'corpus').filter((f) => f.endsWith('.class')).sort();
    expect(committed).toEqual([...corpus.files.keys()].sort());
    for (const [name, bytes] of corpus.files) {
      expect(new Uint8Array(readFileSync(dir + 'corpus/' + name)), name).toEqual(bytes);
    }
  });

  it('has unique ids, one class file per case, and at least 30 valid methods', () => {
    const cases: VerifyCase[] = JSON.parse(read('cases.json'));
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(new Set(cases.map((c) => c.file)).size).toBe(cases.length);
    for (const c of cases) for (const n of c.needs ?? []) expect(existsSync(dir + 'corpus/' + n), n).toBe(true);
    expect(cases.filter((c) => c.family === 'valid').length).toBeGreaterThanOrEqual(30);
  });

  it('has HotSpot\'s verdict for every case and no other', () => {
    const cases: VerifyCase[] = JSON.parse(read('cases.json'));
    const hotspot: Record<string, string> = JSON.parse(read('hotspot.json'));
    expect(Object.keys(hotspot).sort()).toEqual(cases.map((c) => c.id).sort());
    for (const [id, v] of Object.entries(hotspot)) expect(VERDICTS.has(v), `${id}: ${v}`).toBe(true);
  });

  it('has its verdicts recorded for the committed bytes', () => {
    // hotspot-hashes.json is written by the oracle from the files it judged: a class file changed since is unjudged
    const judged: Record<string, string> = JSON.parse(read('hotspot-hashes.json'));
    const committed = readdirSync(dir + 'corpus').filter((f) => f.endsWith('.class')).sort();
    expect(Object.keys(judged).sort()).toEqual(committed);
    for (const f of committed) expect(classHash(new Uint8Array(readFileSync(dir + 'corpus/' + f))), f).toBe(judged[f]);
  });

  it('records the verdicts the corpus is built around', () => {
    const hotspot: Record<string, string> = JSON.parse(read('hotspot.json'));
    expect(hotspot).toMatchObject({
      'int-as-reference': 'java.lang.VerifyError',
      'ret-through-int': 'java.lang.VerifyError',
      'missing-class-run': 'java.lang.NoClassDefFoundError',
      'private-field-read': 'java.lang.IllegalAccessError',
      'methodref-names-interface': 'java.lang.IncompatibleClassChangeError',
      'finally-jsr-valid': 'accept',
    });
  });

  it('has every valid case accepted by HotSpot', () => {
    const cases: VerifyCase[] = JSON.parse(read('cases.json'));
    const hotspot: Record<string, string> = JSON.parse(read('hotspot.json'));
    expect(cases.filter((c) => c.family === 'valid' && hotspot[c.id] !== 'accept').map((c) => `${c.id}: ${hotspot[c.id]}`)).toEqual([]);
  });
});
