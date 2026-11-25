// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * TextST renderer parity with libbluray. Each golden (tools/vm-trace/textst_golden.c, written by npm run vm-trace:golden)
 * is one TextST clip run through libbluray's graphics controller: the whole clip decoded, its CLPI fonts added, its
 * character code set, then GC_CTRL_PG_UPDATE at every dialog's start and end. Here the same clip goes through our
 * TextStDecoder and TextStRenderer (additions off) on FreeType, and each step's overlay operations and the buffered PG
 * plane's hashes (after every flush and at the end of the step) must match.
 *
 * Golden JSON: { clip, charCode, dialogs, steps: [{ nowPts, ops: [{ cmd, pts, x, y, w, h, hash? }], planeHash }] },
 * `hash` on flush operations only.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseClpi } from '@seikou/bdmv/clpi-parser';
import { PesAssembler } from '@seikou/bdmv/demux/pes-assembler';
import { parseSourcePacket } from '@seikou/bdmv/demux/ts-packet';
import { loadFreeType } from '@seikou/engine/fonts/freetype';
import { createTextStGlyphs } from '@seikou/engine/fonts/textst-glyphs';
import { OverlayPlane, type OverlayOp } from '@seikou/pg/overlay-plane';
import { TextStDecoder } from '@seikou/pg/textst-decoder';
import { TextStRenderer } from '@seikou/pg/textst-renderer';

interface GoldenOp { cmd: string; pts: number; x: number; y: number; w: number; h: number; hash?: string }
interface GoldenStep { nowPts: number; ops: GoldenOp[]; planeHash: string }
interface Golden { clip: string; charCode: number; dialogs: number; steps: GoldenStep[] }

const ROOT = new URL('../../', import.meta.url);
const GOLDEN = new URL('./golden/', import.meta.url);
const TEXTST_PID = 0x1800;
const SOURCE_PACKET = 192;

/** The developer's TEXTST_DISC_A (gitignored), wherever it is kept. */
function localDisc(): URL | null {
  for (const dir of ['fixtures/local/TEXTST_DISC_A/', 'fixtures/local/partial/TEXTST_DISC_A/']) {
    const url = new URL(dir, ROOT);
    if (existsSync(new URL('BDMV/', url))) return url;
  }
  return null;
}

/** The segments of the clip's PID 0x1800, in order. */
function textStSegments(m2ts: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const pes = new PesAssembler((p) => { if (p.pid === TEXTST_PID) out.push(p.payload); });
  for (let o = 0; o + SOURCE_PACKET <= m2ts.length; o += SOURCE_PACKET) {
    const packet = parseSourcePacket(m2ts, o);
    if (packet && packet.pid === TEXTST_PID) pes.push(packet);
  }
  pes.flush();
  return out;
}

const freeType = loadFreeType(readFileSync(new URL('packages/engine/wasm/freetype/freetype.wasm', ROOT)));

async function ours(disc: URL, golden: Golden): Promise<GoldenStep[]> {
  const read = (path: string): Uint8Array => readFileSync(new URL(path, disc));
  const decoder = new TextStDecoder();
  for (const segment of textStSegments(read(`BDMV/STREAM/${golden.clip}.m2ts`))) decoder.push(segment);

  const glyphs = createTextStGlyphs(await freeType);
  glyphs.reset();
  for (const font of parseClpi(read(`BDMV/CLIPINF/${golden.clip}.clpi`)).fontFiles) {
    const path = new URL(`BDMV/AUXDATA/${font}.otf`, disc);
    if (existsSync(path)) glyphs.addFont(readFileSync(path));
  }

  const plane = new OverlayPlane(1920, 1080, { buffered: true });
  // hashing the whole plane is slow in JS: hash again only when its visible pixels changed
  let lastHash = plane.hash();
  plane.takeDirty();
  const hash = (): string => {
    if (plane.takeDirty()) lastHash = plane.hash();
    return lastHash;
  };
  let ops: GoldenOp[] = [];
  const renderer = new TextStRenderer({
    displayFlag: () => true,
    onOverlay(op: OverlayOp) {
      plane.apply(op);
      const o: GoldenOp = { cmd: op.cmd, pts: op.pts, x: op.x, y: op.y, w: op.w, h: op.h };
      if (op.cmd === 'flush') o.hash = hash();
      ops.push(o);
    },
    glyphs,
    additions: false,
  });
  if (!decoder.style) throw new Error(`no TextST style in ${golden.clip}`);
  expect(decoder.dialogs.length).toBe(golden.dialogs);
  renderer.setDialogs(decoder.style, decoder.dialogs, golden.charCode);

  const steps: GoldenStep[] = [];
  for (const { nowPts } of golden.steps) {
    ops = [];
    renderer.update(nowPts);
    steps.push({ nowPts, ops, planeHash: hash() });
  }
  glyphs.reset();
  return steps;
}

function goldens(dir: URL, prefix: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith('.json')).sort() : [];
}

describe('TextST parity with libbluray', () => {
  const synthetic = goldens(new URL('textst/', GOLDEN), 'disc-textst-');
  it('has goldens for the UTF-8 clips of disc-textst', () => {
    expect(synthetic).toEqual(['disc-textst-00011.json', 'disc-textst-00012.json']);
  });
  for (const name of synthetic) {
    it(`matches libbluray: ${name}`, async () => {
      const golden = JSON.parse(readFileSync(new URL(`textst/${name}`, GOLDEN), 'utf8')) as Golden;
      expect(await ours(new URL('fixtures/synthetic/disc-textst/', ROOT), golden)).toEqual(golden.steps);
    }, 60_000);
  }

  const disc = localDisc();
  for (const name of goldens(new URL('local/', GOLDEN), 'textst_disc_a-')) {
    it.skipIf(!disc)(`matches libbluray: local/${name}`, async () => {
      const golden = JSON.parse(readFileSync(new URL(`local/${name}`, GOLDEN), 'utf8')) as Golden;
      expect(await ours(disc!, golden)).toEqual(golden.steps);
    }, 120_000);
  }
});
