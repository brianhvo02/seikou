# Sub-path streams placed by their SubPlayItem

A stream on a sub-path (stream type 2) names a sub-path and a clip entry. A player resolves it in three steps: the
sub-path, the SubPlayItem playing at the current time, and that item's clip entry; and it reads the clip at the
item's own time, which the sync fields tie to the main path ("sync_start_PTS_of_PlayItem indicates the position of
the start point of the SubPlayItem specified by the SubPlayItem_In_time, in the reproduction time axis of the
PlayItem specified by sync_PlayItem_id"; with multi-clip entries "a subclip_entry_id is assigned to each clip entry").
Seikou looked a clip up as `subPaths[id].items[subClipId]`, dropped a multi-clip item's other entries, and read the
clip at the main clip's times (audit D5).

## What changed

- `parseMpls` keeps every clip entry of a sub play item: `SubPlayItem.clips` (`SubClipEntry`), the first being the
  item's own `clipId`, `codecId` and `stcId`, read as libbluray's `_parse_subplayitem` reads them.
- `subPathPlace(subPaths, timelineItems, subPathId, subClipId, playlist45)` (`nav/sub-path.ts`): each SubPlayItem
  starts at `item.start + (syncPts - item.inTime)` on the playlist's time line; the latest to have started is the one
  playing; its clip entry `subClipId` (the first when the id is past the entries) is read at
  `inTime + (playlist45 - start)`.
- PG on a sub-path (Seikou's addition) uses it through `TextStHost.subPathAt`: the clip read follows the SubPlayItem
  playing (a change of clip starts a new read), and display sets are taken at the sub-clip's own time, up to the
  SubPlayItem's OUT time and the play item's end.

## Kept as it was, on purpose

- **A fallback to the old reading.** `subPathPlace` answers null when an item's sync fields place nothing: a play item
  that is not there, or a `syncPts` outside its play item (authoring tools leave it 0). Then the clip is
  `items[subClipId]` at the main clip's own times, as before, so no disc that showed its subtitles loses them.
- **TextST** still takes `items[subClipId]` and its own timing (`2026-11-24-textst-design.md`, "as libbluray ignores
  it"): its drawing is compared with libbluray's, and the one disc here that carries it plays right.
- **IG on a sub-path** (`_preload_ig_subpath`) is the port of libbluray and is not synchronous.
- **Picture-in-picture windows** already read the sync fields (`pip/pip-window.ts`).

## Left

- Audio on a sub-path (audit E5) needs a second reader beside the main one; `subPathPlace` is what it will read by.
- No disc in the library is known to carry PG on a sub-path with times of its own; this rests on unit tests.
