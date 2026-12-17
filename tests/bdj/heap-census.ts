// How much Java heap a BD-J disc's start-up allocates and how much is alive at its first playlist, as the heap's
// block of memory counts them (a 16-byte header, 8 bytes a field, elements packed by type):
// node --import tsx tests/bdj/heap-census.ts <disc dir>. Sizes the heap and its collector.
import { collectNow, heapStats, liveObjects } from '@seikou/bdj/jvm/store';
import { replayPlayerBdj } from './replay-player';

const disc = process.argv[2] ?? 'fixtures/local/BDJ_DISC_A';
let report = '';
await replayPlayerBdj(disc, {
  until: 'selectPlaylistN', occurrence: 1, timeoutMs: 240_000,
  beforeClose: () => {
    const made = heapStats();
    collectNow();
    const live = liveObjects();
    report =
      `allocated ${made.allocations} objects, ${(made.allocatedBytes / 1e6).toFixed(1)} MB; ` +
      `alive at the first playlist ${live.objects} objects, ${(live.bytes / 1e6).toFixed(1)} MB (largest ${(live.largest / 1e6).toFixed(2)} MB)`;
  },
});
console.log(report);
process.exit(0);
