// SPDX-License-Identifier: LGPL-3.0-or-later
// A smoke of the BD-J C module compiled into the app (`--native-smoke`): the heap made on the app's block, the layout
// version checked, the C allocator and TypeScript's taking turns over the same heap, and a hand-assembled loop run by
// the C loop (through native/driver.ts) and by the TypeScript interpreter, timed per instruction.
// A test driver, as the package's tests are: it writes class ids into objects and checks the block's header, so it
// imports the storage (the block, the raw allocator, the layout's words), which the app's other scripts never do.
import { Block } from '../../packages/bdj/src/jvm/block';
import { Jvm } from '../../packages/bdj/src/jvm/jvm';
import type { JMethod } from '../../packages/bdj/src/jvm/loader';
import { Invoke, complete, execute } from '../../packages/bdj/src/jvm/interpreter';
import { CONSTRAINED_HEAP, I32, allocateObject, heapBlockSizes, heapBuffer, registerClass } from '../../packages/bdj/src/jvm/store';
import type { NativeModule } from '../../packages/bdj/src/jvm/native/module';
import { JThread } from '../../packages/bdj/src/jvm/threads';
import type { JValue } from '../../packages/bdj/src/jvm/values';
import { executeMethodNative } from '../../packages/bdj/src/jvm/native/driver';
import { EXIT_RETURNED, HEAP_SIZE, LAYOUT_VERSION, OBJECT_CLASS } from '../../packages/bdj/src/jvm/native/layout';
import { assembleClass } from '../../tests/helpers/jvm-asm';
import { appNative, hostModule } from './native-module';

declare const readBin: (p: string) => Uint8Array<ArrayBuffer>; declare const say: (s: string) => void; declare const now: () => number;

const MB = 1024 * 1024;
const hex = (v: number): string => '0x' + (v >>> 0).toString(16);

/** The C module's self-test, computed here (as packages/bdj/src/jvm/native/module.test.ts does). */
function selftest(x: number): number {
  const table = [0x9e3779b9, 0x7f4a7c15, 0xf39cc060, 0x5ced1b6f, 0x1b873593, 0xcc9e2d51, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0xd3a2646c, 0xfd7046c5];
  let h = 0;
  for (let i = 0; i < 8; i++) h = Math.imul((h ^ (table[((x + i) >>> 0) % 12]! ^ i)) >>> 0, 0x01000193) >>> 0;
  return h;
}

/**
 * static int sum(int n) { int s = 0; for (int i = 0; i < n; i++) s += i; return s; }: nine instructions a turn
 * (iload_2 iload_0 if_icmpge iload_1 iload_2 iadd istore_1 iinc goto), and nine besides: four before the loop, its
 * last test, and the two that return.
 */
const SUM_CODE = [
  0x03, 0x3c, // iconst_0, istore_1
  0x03, 0x3d, // iconst_0, istore_2
  0x1c, 0x1a, 0xa2, 0x00, 0x0d, // 4: iload_2, iload_0, if_icmpge +13 (to 19)
  0x1b, 0x1c, 0x60, 0x3c, // iload_1, iload_2, iadd, istore_1
  0x84, 0x02, 0x01, // iinc 2 1
  0xa7, 0xff, 0xf4, // goto -12 (to 4)
  0x1b, 0xac, // 19: iload_1, ireturn
];
const TURNS = 6_000_000;
const INSTRUCTIONS = 9 * TURNS + 9;
const EXPECTED = Number(BigInt.asIntN(32, (BigInt(TURNS) * BigInt(TURNS - 1)) / 2n));

function newJvm(native?: NativeModule): Jvm {
  const j = (n: string): Uint8Array => readBin(n);
  return new Jvm({
    bootJars: [j('libbluray-j2se.jar'), j('libbluray-awt-j2se.jar'), j('rt-bdj.jar')],
    nowMs: () => Date.now(),
    setTimer: () => () => {},
    stdout: () => {},
    stderr: () => {},
    ...(native !== undefined ? { native } : {}),
  });
}

/** Runs static `m` to its end in the TypeScript interpreter on a thread of its own; its return value. */
function runTs(jvm: Jvm, m: JMethod, args: readonly JValue[]): JValue | undefined {
  const t = new JThread(1 << 29, null);
  let value: JValue | undefined;
  let thrown: number | null = null;
  complete(jvm, t, new Invoke(m, args, (ret) => ((value = ret), undefined), (e) => ((thrown = e), undefined)));
  const reason = execute(jvm, t, 2 ** 31 - 1);
  if (reason !== 'finished' || thrown !== null) throw new Error(`the TypeScript run ended ${reason}${thrown !== null ? ' with an exception' : ''}`);
  return value;
}

function smoke(): void {
  const n = appNative();
  if (typeof n === 'string') return say(`native smoke: ${n}`);
  // the heap on the app's block, of the constrained profile's sizes, as the Mac host lays it (hostModule)
  const want = heapBlockSizes(CONSTRAINED_HEAP);
  const module = hostModule(n, CONSTRAINED_HEAP);
  const buffer = module.memory.buffer as ArrayBuffer;
  const app = { module, backing: { buffer: () => buffer, grow: (toBytes: number) => toBytes <= buffer.byteLength } };
  say(`native: layout version ${hex(module.layoutVersion())} (script ${hex(LAYOUT_VERSION)}), block ${Math.floor(buffer.byteLength / MB)} MB open of ${Math.floor(n.reserved / MB)} MB reserved, plane copy ${module.planeCopy ? 'offered' : 'absent'}, streams in host memory ${module.hostStreams}`);
  let wrongSelf = 0;
  for (const x of [0, 1, 7, 11, 12, 1000, 0xffffffff]) if (module.selftest(x) !== selftest(x)) wrongSelf++;
  say(`native: selftest ${wrongSelf === 0 ? 'ok' : `${wrongSelf} of 7 WRONG`}; fmod(7.5, 2) ${module.fmod(7.5, 2)}, fmodf(-7.25, 2) ${module.fmodf(-7.25, 2)}`);
  const size = new Int32Array(buffer, HEAP_SIZE, 1)[0]!;
  say(`heap: maximum ${(want.maxBytes / MB).toFixed(1)} MB, size ${(size / MB).toFixed(1)} MB, on the app's buffer ${heapBuffer() === buffer}`);

  // the C allocator and TypeScript's taking turns, every object given its class id at once
  const ids: number[] = [];
  for (let slots = 0; slots <= 30; slots++) ids.push(registerClass(undefined, { slots, refSlots: new Int32Array(0), elementBytes: 0, refElements: false }));
  const seen = new Set<number>();
  let byC = 0, byTs = 0, refused = 0, wrongAt = 0;
  const t0 = now();
  for (let i = 0; i < 20_000; i++) {
    const k = (i * 7919) % ids.length;
    const bytes = 16 + 8 * k;
    let at: number;
    if ((i & 1) === 0) {
      at = app.module.alloc(bytes);
      if (at === 0) { refused++; at = allocateObject(ids[k]!, false); } else { I32[(at + OBJECT_CLASS) >>> 2] = ids[k]!; byC++; }
    } else {
      at = allocateObject(ids[k]!, false);
      byTs++;
    }
    if (at === 0 || at % 8 !== 0 || seen.has(at)) wrongAt++;
    seen.add(at);
  }
  let valid = 'valid';
  try { Block.attach(app.backing); } catch (e) { valid = `NOT VALID: ${(e as Error).message}`; }
  say(`alloc: ${byC} by C, ${byTs} by TypeScript, ${refused} refused by C, ${wrongAt} wrong offsets, ${(now() - t0).toFixed(0)} ms; the block's header ${valid}`);

  // the loop, in C and in the TypeScript interpreter, on one heap
  const tsJvm = newJvm();
  const nJvm = newJvm(app.module);
  const bytes = assembleClass('smoke/Sum', [{ name: 'sum', desc: '(I)I', code: SUM_CODE, maxStack: 2, maxLocals: 3 }]);
  tsJvm.loader.define('smoke/Sum', bytes, null, null);
  nJvm.loader.define('smoke/Sum', bytes, null, null);
  const nm = nJvm.loader.loadBoot('smoke/Sum')!.methods.get('sum(I)I')!;
  const tm = tsJvm.loader.loadBoot('smoke/Sum')!.methods.get('sum(I)I')!;
  // a short run first, so that the method's code is in the block and the class initialised before the timing
  executeMethodNative(nJvm, app.module, nm, [10]);
  const budget = 2 ** 31 - 1;
  const t1 = now();
  const o = executeMethodNative(nJvm, app.module, nm, [TURNS], { budget, slice: budget });
  const cMs = now() - t1;
  if (o.exit === 'rejected') return say(`run: the code check rejected the loop: ${o.reason}`);
  const used = budget - o.budgetLeft;
  const okC = o.exit === EXIT_RETURNED && o.value === EXPECTED;
  say(`run C: exit ${o.exit}, result ${String(o.value)} ${okC ? 'ok' : `WRONG (expected ${EXPECTED})`}, ${used} instructions (expected ${INSTRUCTIONS}), ${cMs.toFixed(0)} ms, ${(cMs * 1e6 / used).toFixed(2)} ns an instruction`);
  const t2 = now();
  const v = runTs(tsJvm, tm, [TURNS]);
  const tsMs = now() - t2;
  say(`run TypeScript: result ${String(v)} ${v === EXPECTED ? 'ok' : 'WRONG'}, ${tsMs.toFixed(0)} ms, ${(tsMs * 1e6 / INSTRUCTIONS).toFixed(2)} ns an instruction, ${(tsMs / cMs).toFixed(1)} times the C loop's time`);
  tsJvm.dispose();
  nJvm.dispose();
  say('native smoke done');
}

try { smoke(); } catch (e) { say('native smoke FAILED ' + ((e as Error)?.stack ?? String(e))); }
