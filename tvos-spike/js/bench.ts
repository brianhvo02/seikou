import { M2tsReader } from '../../packages/bdmv/src/demux/m2ts-reader';
import { Jvm } from '../../packages/bdj/src/jvm/jvm';
import { Vfs } from '../../packages/bdj/src/jvm/vfs';
import { ZipArchive } from '../../packages/bdj/src/jvm/zip';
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
async function jvm(): Promise<void> {
  const j = (n: string) => readBin(R + n);
  const RT = j('rt-bdj.jar');
  let out = '';
  const t0 = now();
  const vm = new Jvm({ bootJars: [j('libbluray-j2se.jar'), j('libbluray-awt-j2se.jar'), RT, j('conformance.jar')], nowMs: () => Date.now(),
    setTimer: (_ms: number, fn: () => void) => { let live = true; Promise.resolve().then(() => { if (live) fn(); }); return () => { live = false; }; },
    stdout: (s: string) => { out += s; }, stderr: () => {}, jit: 'off',
    vfs: new Vfs({ disc: null, jdkLib: ZipArchive.open(RT), nowMs: () => Date.now() }), systemProperties: new Map([['awt.toolkit', 'java.awt.BDToolkit']]) } as any);
  await vm.boot();
  const t1 = now(); say('jvm boot: ' + ((t1 - t0) / 1000).toFixed(2) + ' s');
  for (const name of ['Arith', 'Strings', 'Collections', 'Sorted']) {
    const ta = now();
    for (let k = 0; k < REPS; k++) {
    const args = vm.heap.newArray(vm.loader.arrayOf(vm.loader.loadBoot('java/lang/String')!), 0);
    await vm.callStatic('conformance/' + name, 'main', '([Ljava/lang/String;)V', [args]);
    }
    say('jvm ' + name + ': ' + ((now() - ta) / 1000).toFixed(2) + ' s');
  }
  say('jvm output chars ' + out.length);
}
demux().then(jvm).then(() => say('done'), (e) => say('FAILED ' + (e && e.stack || e)));
