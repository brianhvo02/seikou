import { M2tsReader } from '../../packages/bdmv/src/demux/m2ts-reader';
import { Jvm } from '../../packages/bdj/src/jvm/jvm';
import { Vfs } from '../../packages/bdj/src/jvm/vfs';
import { ZipArchive } from '../../packages/bdj/src/jvm/zip';
import { heapStats } from '../../packages/bdj/src/jvm/store';
import type { NativeModule } from '../../packages/bdj/src/jvm/native/module';
import { appNative, exitsLine, hostModule } from './native-module';
declare const readBin: (p: string) => Uint8Array<ArrayBuffer>; declare const say: (s: string) => void; declare const now: () => number;
const R = '';
declare const ROUNDS: number; declare const REPS: number;
async function demux(): Promise<void> {
  const clip = readBin('00001.m2ts');
  const source: any = { exists: () => true, size: () => clip.length, list: () => [], read: async (_p: string, o: number, l: number) => clip.subarray(o, o + l) };
  // every PID in the clip
  const pids = new Set<number>(); for (let i = 4; i + 188 <= clip.length; i += 192) pids.add(((clip[i + 1]! & 0x1f) << 8) | clip[i + 2]!);
  let bytes = 0, pes = 0; const t0 = now();
  for (let round = 0; round < ROUNDS; round++) {
    const r = new M2tsReader({ source, path: 'x', startSpn: 0, pids });
    for (let b = await r.next(); b !== null; b = await r.next()) pes += b.length;
    bytes += clip.length;
  }
  const s = (now() - t0) / 1000;
  say('demux: ' + (bytes / 1e6 / s).toFixed(1) + ' MB/s (' + pes + ' PES, ' + s.toFixed(2) + ' s)');
}
/**
 * The conformance programs' output, each run checked against what HotSpot prints (tests/bdj/conformance/<name>.out,
 * bundled): on the C loop when the app gives the C module (the heap on its block, as the Mac host lays it), on the
 * TypeScript interpreter with `--bdj-ts` or when it gives none.
 */
async function jvm(): Promise<void> {
  const j = (n: string) => readBin(R + n);
  const RT = j('rt-bdj.jar');
  const n = appNative();
  let native: NativeModule | undefined;
  if (typeof n === 'string') say(`jvm: the TypeScript interpreter (${n})`);
  else {
    native = hostModule(n);
    say(`jvm: the C loop (native mode), plane copy ${native.planeCopy ? 'offered' : 'absent'}, streams in host memory ${native.hostStreams}`);
    n.stats_start();
  }
  let out = '';
  let wrong = 0;
  const t0 = now();
  const vm = new Jvm({ native: native ?? null, bootJars: [j('libbluray-j2se.jar'), j('libbluray-awt-j2se.jar'), RT, j('conformance.jar')], nowMs: () => Date.now(),
    setTimer: (_ms: number, fn: () => void) => { let live = true; Promise.resolve().then(() => { if (live) fn(); }); return () => { live = false; }; },
    stdout: (s: string) => { out += s; }, stderr: () => {},
    vfs: new Vfs({ disc: null, jdkLib: ZipArchive.open(RT), nowMs: () => Date.now() }), systemProperties: new Map([['awt.toolkit', 'java.awt.BDToolkit']]) } as any);
  await vm.boot();
  const t1 = now(); say('jvm boot: ' + ((t1 - t0) / 1000).toFixed(2) + ' s');
  let stats = typeof n === 'string' ? null : n.stats_peek();
  if (stats !== null && typeof n !== 'string') say('jvm boot: ' + exitsLine(null, stats));
  for (const name of ['Arith', 'Strings', 'Collections', 'Sorted']) {
    const expected = new TextDecoder().decode(readBin(name + '.out'));
    const ta = now();
    for (let k = 0; k < REPS; k++) {
      out = '';
      const args = vm.heap.newArray(vm.loader.arrayOf(vm.loader.loadBoot('java/lang/String')!), 0);
      await vm.callStatic('conformance/' + name, 'main', '([Ljava/lang/String;)V', [args]);
      if (out !== expected) { wrong++; say(`jvm ${name}: run ${k + 1} WRONG OUTPUT (${out.length} characters, ${expected.length} expected)`); }
    }
    say('jvm ' + name + ': ' + ((now() - ta) / 1000).toFixed(2) + ' s for ' + REPS + ' runs');
    if (stats !== null && typeof n !== 'string') { const s = n.stats_peek(); say(`jvm ${name}: ` + exitsLine(stats, s)); stats = s; }
  }
  const h = heapStats();
  say(`jvm outputs: ${wrong === 0 ? 'all right' : `${wrong} WRONG`} (4 programs, ${REPS} runs each, against HotSpot's); collections ${h.collections}, ${h.collectMs.toFixed(0)} ms`);
  vm.dispose();
}
demux().then(jvm).then(() => say('done'), (e) => say('FAILED ' + (e && e.stack || e)));
