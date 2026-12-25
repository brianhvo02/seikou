// SPDX-License-Identifier: LGPL-3.0-or-later
// Joins JMVC's four sequences (scripts/make-mvc-es.sh) into the two streams a 3D Blu-ray carries and writes them with
// the checksums of the encoder's reconstruction of each view.
//
// The base view is plain H.264: an access unit delimiter (NAL type 9), then the sequence's parameter sets at its
// first picture, then the slice; JMVC's prefix NAL units (14), its subset sequence parameter set (15) and the picture
// parameter set of the dependent view are left out, as a disc's base view has none. A dependent access unit starts
// with the view and dependency representation delimiter (24), then the subset sequence parameter set and its picture
// parameter set at a sequence's first picture, then the slice (20).
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [work, outDir] = process.argv.slice(2);
if (!work || !outDir) {
  console.error('usage: tsx scripts/make-mvc-es.ts <jmvc output dir> <outDir>  (fixtures/synthetic/mvc-es)');
  process.exit(1);
}

const SEQUENCES = 4;
const PICTURES = 24;
const START_CODE = new Uint8Array([0, 0, 0, 1]);

/** The NAL units of an Annex B stream, without start codes or trailing zero bytes. */
function nalUnits(bytes: Uint8Array): Uint8Array[] {
  const starts: number[] = [];
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
      starts.push(i);
      i += 3;
    }
  }
  return starts.map((at, k) => {
    let end = starts[k + 1] ?? bytes.length;
    while (end > at + 4 && bytes[end - 1] === 0) end--;
    return bytes.subarray(at + 3, end);
  });
}

const typeOf = (nal: Uint8Array): number => nal[0]! & 31;

/** The sequence parameter set id a picture parameter set names (its second ue(v)); neither needs emulation prevention removed this early. */
function ppsSpsId(nal: Uint8Array): number {
  let bit = 8;
  const ue = (): number => {
    let zeros = 0;
    while (((nal[bit >> 3]! >> (7 - (bit & 7))) & 1) === 0) {
      zeros++;
      bit++;
    }
    let value = 0;
    for (let i = 0; i <= zeros; i++) {
      value = (value << 1) | ((nal[bit >> 3]! >> (7 - (bit & 7))) & 1);
      bit++;
    }
    return value - 1;
  };
  ue();
  return ue();
}

/** Groups NAL units into pictures, each ending with its slice. */
function pictures(units: Uint8Array[], isSlice: (type: number) => boolean): Uint8Array[][] {
  const out: Uint8Array[][] = [];
  let current: Uint8Array[] = [];
  for (const nal of units) {
    current.push(nal);
    if (isSlice(typeOf(nal))) {
      out.push(current);
      current = [];
    }
  }
  return out;
}

const annexB = (units: Uint8Array[]): Uint8Array => Buffer.concat(units.flatMap((nal) => [START_CODE, nal]));

const base: Uint8Array[] = [];
const dependent: Uint8Array[] = [];
const hashes = [createHash('sha256'), createHash('sha256')];
for (let k = 0; k < SEQUENCES; k++) {
  const b = pictures(
    nalUnits(readFileSync(join(work, `o${k}_0.264`))).filter((nal) => typeOf(nal) !== 14 && typeOf(nal) !== 15 && !(typeOf(nal) === 8 && ppsSpsId(nal) !== 0)),
    (t) => t === 1 || t === 5,
  );
  const d = pictures(
    nalUnits(readFileSync(join(work, `o${k}_1.264`))).filter((nal) => typeOf(nal) !== 7 && !(typeOf(nal) === 8 && ppsSpsId(nal) === 0)),
    (t) => t === 20,
  );
  if (b.length !== PICTURES || d.length !== PICTURES) throw new Error(`sequence ${k}: ${b.length} base and ${d.length} dependent pictures, expected ${PICTURES}`);
  for (let i = 0; i < PICTURES; i++) {
    base.push(annexB([new Uint8Array([0x09, 0x10]), ...b[i]!]));
    dependent.push(annexB([new Uint8Array([0x18, 0x10]), ...d[i]!]));
  }
  hashes[0]!.update(readFileSync(join(work, `r${k}_0.yuv`)));
  hashes[1]!.update(readFileSync(join(work, `r${k}_1.yuv`)));
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'base.264'), Buffer.concat(base));
writeFileSync(join(outDir, 'dependent.264'), Buffer.concat(dependent));
writeFileSync(
  join(outDir, 'reference.json'),
  `${JSON.stringify({ width: 320, height: 176, pictures: SEQUENCES * PICTURES, keyEvery: PICTURES, leftSha256: hashes[0]!.digest('hex'), rightSha256: hashes[1]!.digest('hex') }, null, 2)}\n`,
);
console.log(`wrote ${outDir}: ${base.length} pictures a view`);
