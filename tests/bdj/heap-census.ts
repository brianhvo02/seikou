// How much Java heap a BD-J disc's start-up allocates and how much is alive at its first playlist, in the layout
// of the native interpreter's design (a 16-byte header, 8 bytes a field, elements packed by type):
// node --expose-gc --import tsx tests/bdj/heap-census.ts <disc dir>. Sizes the heap and its collector.
import { Heap } from '@seikou/bdj/jvm/heap';
import { arrayLength, classOf, elements, isArray } from '@seikou/bdj/jvm/object';
import type { JObject } from '@seikou/bdj/jvm/values';
import { replayPlayerBdj } from './replay-player';

const disc = process.argv[2] ?? 'fixtures/local/BDJ_DISC_A';
const refs: WeakRef<JObject>[] = [];
let allocated = 0;
const size = (o: JObject): number => {
  const per = isArray(o) ? ((elements(o) as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 4) : 0;
  const body = isArray(o) ? arrayLength(o) * per : classOf(o).fieldTemplate.length * 8;
  return 16 + ((body + 7) & ~7);
};
const proto = Heap.prototype as unknown as Record<string, (...a: unknown[]) => JObject>;
for (const name of Object.getOwnPropertyNames(proto)) {
  if (!/^new(Object|Array)$/.test(name)) continue;
  const made = proto[name]!;
  proto[name] = function (this: unknown, ...a: unknown[]): JObject {
    const o = made.apply(this, a);
    refs.push(new WeakRef(o));
    allocated += size(o);
    return o;
  };
}
const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error('run with node --expose-gc');
let report = '';
await replayPlayerBdj(disc, {
  until: 'selectPlaylistN', occurrence: 1, timeoutMs: 240_000,
  beforeClose: () => {
    gc();
    let live = 0, bytes = 0, largest = 0;
    for (const r of refs) { const o = r.deref(); if (o) { live++; const s = size(o); bytes += s; if (s > largest) largest = s; } }
    report = `allocated ${refs.length} objects, ${(allocated / 1e6).toFixed(1)} MB; alive at the first playlist ${live} objects, ${(bytes / 1e6).toFixed(1)} MB (largest ${(largest / 1e6).toFixed(2)} MB)`;
  },
});
console.log(report);
process.exit(0);
