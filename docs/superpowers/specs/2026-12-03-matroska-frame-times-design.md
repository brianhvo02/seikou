# `frameTimes`: a Matroska track's frame times from its block headers

Date: 2026-12-03. Package: `@seikou/matroska`.

## Why

A subtitle editor needs the time of every video frame and which frames are key frames before it can show a frame number, step by one frame or snap a subtitle to a frame. Today the only way to get that list from `@seikou/matroska` is to iterate `blocksFrom(0)`, which reads every cluster whole. For a film of several gigabytes that is every byte of the file, to learn a few bytes about each frame.

The player does not need this. It is added for Hikkō, the subtitle editor that uses this package, and it is useful to anything else that wants a frame list.

## What

One method on `MatroskaFile`:

```ts
frameTimes(track: number, options?: FrameTimesOptions): Promise<MkvFrameTimes>;

interface MkvFrameTimes {
  /** Each block's time on the Segment's timeline in milliseconds, as `MkvBlock.timeMs`. */
  readonly timesMs: Float64Array;
  /** 1 where the block is a key frame (as `MkvBlock.keyframe`), else 0. */
  readonly keyframes: Uint8Array;
}
interface FrameTimesOptions {
  signal?: AbortSignal;
  onProgress?: (readBytes: number, totalBytes: number) => void;
}
```

The entries are in file order, which for video is decode order; a caller that wants presentation order sorts by time. The times and flags are the same values `blocksFrom` gives for the same blocks.

## How

It visits every cluster (found through the scan `blocksFrom` already uses for files without Cues) and walks the cluster's children through a small read-ahead window. For a `Timestamp` it reads the value. For a `SimpleBlock` it reads the track number, the relative timestamp and the flags, which are the first bytes of the block, and then moves to the next element by offset: when that lies past the window, the frame data in between is never read. For a `BlockGroup` it walks the group's children the same way, reading the `Block`'s header and noting whether a `ReferenceBlock` is present. Every other element is skipped by its size.

The window is 64 KiB where elements are smaller than that, and 2 KiB for the 16 elements after one that is larger. A read of a `File` in a browser costs about 0.12 ms however short it is, so one small read for each frame (the first version, with a 2 KiB window throughout) took 36,904 reads and 2.8 s in Node on a 373 MB, 36,000-frame file, and 4.4 s in Chrome. Reading ordinary frames through takes 6,008 reads and 0.8 s on the same file, at the price of reading most of its bytes. Frames larger than 64 KiB, as on a disc, are still skipped: there the data is most of the file and a read for each frame is the cheaper way.

## What it does not do

- It does not split laced blocks: a laced block counts once, at the block's time. Video is not laced.
- It keeps nothing between calls and writes nothing to disk.
- It does not use the Cues, which name only some blocks.

## Errors

`MkvReadError` for a truncated or malformed cluster, ending with the reader's name as the package's other errors do. The signal's reason when it aborts, checked between reads.

## Tests

- The same times and flags as `blocksFrom(0)` for a written file, for a file without Cues, for one without a SeekHead, and for the encoder's fixture files.
- A file with large frames is listed after reading under 5% of its bytes.
- A `BlockGroup` with a `ReferenceBlock` is not a key frame.
- A track with no blocks, and a track number the file does not have, give empty lists.
- Progress reaches the file's size; an abort rejects; a cluster cut short rejects with `MkvReadError`.
