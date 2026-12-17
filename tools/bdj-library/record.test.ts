// SPDX-License-Identifier: LGPL-3.0-or-later
// The library check's record path end to end, without the library: a copy of the synthetic disc-bdj whose title Xlet is
// a made-up class the verifier cannot pass (startXlet merges a String with a class no loader holds), run through
// check.ts's child (--run-ours) in each interpreter under BDJ_VERIFY=count. Each run takes about 10 s.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { assembleClass, storedZip } from '../../tests/helpers/jvm-asm';
import type { RunRecord } from './classify';
import { classHash } from './classes';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CHECK = fileURLToPath(new URL('./check.ts', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'bdj-library-record-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ref = (c: string, n: string, d: string): { c: readonly ['method', string, string, string] } => ({ c: ['method', c, n, d] });
/** The made-up title Xlet: startXlet's two paths meet with a String and a `zz/Nowhere` on the stack. */
const TITLE = assembleClass(
  'bdjweb/test/TitleXlet',
  [
    { name: '<init>', desc: '()V', access: 1, maxStack: 1, maxLocals: 1, code: [0x2a, 0xb7, ref('java/lang/Object', '<init>', '()V'), 0xb1] },
    { name: 'initXlet', desc: '(Ljavax/tv/xlet/XletContext;)V', access: 1, maxStack: 1, maxLocals: 2, code: [0xb1] },
    // iconst_1; ifeq +9; ldc_w "s"; goto +7; aconst_null; checkcast zz/Nowhere; pop; return
    { name: 'startXlet', desc: '()V', access: 1, maxStack: 1, maxLocals: 1, code: [0x04, 0x99, 0x00, 0x09, 0x13, { c: ['string', 's'] }, 0xa7, 0x00, 0x07, 0x01, 0xc0, { c: ['class', 'zz/Nowhere'] }, 0x57, 0xb1] },
    { name: 'pauseXlet', desc: '()V', access: 1, maxStack: 1, maxLocals: 1, code: [0xb1] },
    { name: 'destroyXlet', desc: '(Z)V', access: 1, maxStack: 1, maxLocals: 2, code: [0xb1] },
  ],
  [],
  'java/lang/Object',
  { interfaces: ['javax/tv/xlet/Xlet'], major: 49 },
);

/** disc-bdj with its jar's TitleXlet replaced by TITLE (FirstPlayXlet kept, taken from the committed jar's bytes). */
function madeUpDisc(): string {
  const dir = join(scratch, 'disc');
  cpSync(fileURLToPath(new URL('../../fixtures/synthetic/disc-bdj', import.meta.url)), dir, { recursive: true });
  const jar = join(dir, 'BDMV', 'JAR', '00000.jar');
  const first = zipEntry(new Uint8Array(readFileSync(jar)), 'bdjweb/test/FirstPlayXlet.class');
  writeFileSync(jar, storedZip([['bdjweb/test/FirstPlayXlet.class', first], ['bdjweb/test/TitleXlet.class', TITLE]]));
  return dir;
}

/** An entry of a zip, found by its local header (stored, or deflated and inflated here). */
function zipEntry(zip: Uint8Array, name: string): Uint8Array {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let at = 0; at + 30 <= zip.length && v.getUint32(at, true) === 0x04034b50; ) {
    const method = v.getUint16(at + 8, true);
    const size = v.getUint32(at + 18, true);
    const nameLen = v.getUint16(at + 26, true);
    const extra = v.getUint16(at + 28, true);
    const entry = new TextDecoder().decode(zip.subarray(at + 30, at + 30 + nameLen));
    const data = zip.subarray(at + 30 + nameLen + extra, at + 30 + nameLen + extra + size);
    if (entry === name) {
      if (method === 0) return data;
      return new Uint8Array(inflateRawSync(data));
    }
    at += 30 + nameLen + extra + size;
  }
  throw new Error(`no ${name} in the jar`);
}

const disc = madeUpDisc();

describe('the record of a run (check.ts --run-ours)', () => {
  for (const [native, interpreter] of [[false, 'typescript'], [true, 'c-loop']] as const) {
    it(`carries a refusal by hash, kind and reason, with the mode and the interpreter (${interpreter})`, () => {
      const out = join(scratch, `${interpreter}.json`);
      const env: NodeJS.ProcessEnv = { ...process.env, BDJ_VERIFY: 'count' };
      delete env.BDJ_NATIVE;
      if (native) env.BDJ_NATIVE = '1';
      // a short step timeout: the made-up title draws nothing, so the script's first wait ends the run
      const r = spawnSync(process.execPath, ['--import', 'tsx', CHECK, '--run-ours', disc, out, '10'], { cwd: ROOT, env, encoding: 'utf8', timeout: 90_000 });
      expect(r.status, r.stderr).toBe(0);
      const rec = JSON.parse(readFileSync(out, 'utf8')) as RunRecord;
      expect(rec.verify?.mode).toBe('count');
      expect(rec.verify?.interpreter).toBe(interpreter);
      expect(rec.verify?.verified).toBeGreaterThan(0);
      expect(rec.verify?.refused).toEqual([{ classHash: classHash(TITLE), kind: 'verify', reason: 'missing-class' }]);
    }, 120_000);
  }
});
