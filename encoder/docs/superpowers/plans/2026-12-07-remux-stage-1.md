# Encoder remux, stage 1: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `seikou-encode encode <disc> … --remux --release <base>` writes episode remuxes (H.264 copied, LPCM as FLAC, AC-3/E-AC-3/DTS copied, the helper's ASS, fonts, PGS, chapters and tags) into a release folder with an `Extras/` folder, named as the owner names releases.

**Architecture:** The planner, saved record, subtitle tracks, PGS, tags and the `.partial`/abort handling stay as they are. `encodePlan`'s muxing and cleanup move into a shared `muxPlan`, which takes its track sources from either the encode (SVT-AV1, opusenc) or the remux (an H.264 copier over `@seikou/bdmv`'s demuxer, `flac --ogg` behind the existing BestSource audio script, a lossy-frame copier). `@seikou/matroska`'s writer learns codec ids other than AV1 and Opus, decode-order video and codec-timed audio.

**Tech Stack:** TypeScript (strict), Node, Vitest, `@seikou/bdmv`, `@seikou/matroska`, VapourSynth + BestSource, the `flac` CLI (`brew install flac`).

**Spec:** `encoder/docs/superpowers/specs/2026-12-07-remux-design.md`. This plan is stage 1 of three: stage 2 is TrueHD (Atmos), DTS-HD (MA, HR, DTS:X), HEVC and Dolby Vision; stage 3 is the app (Remux profiles, the queue dialog, extra marking on the Episodes page, `jobCli`). Stage 1 refuses what stage 2 adds, with a clear message.

## Global Constraints

- New files start with `// SPDX-License-Identifier: LGPL-3.0-or-later`; every export has a doc comment, and no comment names plans, tasks or stages (`tests/documentation.test.ts`).
- No ffmpeg and no MKVToolNix: external tools run as child processes joined by pipes (`vspipe`, `flac`).
- `@seikou/matroska` stays free of `node:` and `Buffer` (`no-node.test.ts`); a change to its public API updates `public-api.txt`, the README, an example per new public function, and `npm run devsite:model`.
- The repo is public: fixtures and tests use made-up names (`Lantern.Road`, group `grp`).
- Seikou's server, player and NAS wire do not change. `--remux` refuses `--nas` and `--web`.
- Exit codes as the encoder README defines them: 2 for usage and for refused input (an unsupported codec, a cut not on a key frame, a missing episode number), 1 for tool or write failures, 3 for missing tools.
- Run encoder tests with `npx vitest run --project encoder`; tests that need `vspipe`, BestSource or `flac` skip without them (`encoder/tests/helpers/tools.ts`).

## Review Focus

1. A chapter mark that is not on a key frame: the run refuses before writing that episode, naming the chapter and its time, and keeps earlier episodes (Task 5 test `refuses a start that is not a key frame`).
2. Open GOPs at a boundary: no block before 0 ms and none undecodable at an episode's start; the episode before ends short rather than gaining frames it can't decode (Task 5 tests `drops leading pictures`, `keeps a trailing reference a kept picture needs`).
3. 24-bit LPCM comes out as 24-bit FLAC, not 32 or 16 (Task 6 test `keeps 24-bit depth`).
4. Running `--remux` into a folder that already holds the release: an extras job adds to it and never touches the episodes there (Task 8 test `adds extras to the existing release folder`).
5. A disc with TrueHD, DTS-HD, HEVC, MPEG-2 or VC-1: refused at planning with exit 2 and a message naming the stream, before any file is written (Task 9 test `refuses streams stage 1 does not copy`).

---

### Task 1: Move the audio framer into `@seikou/bdmv`

The encoder needs the engine's `AudioFramer` to cut AC-3, E-AC-3 and DTS frames, and `@seikou/engine` exports no submodules. The framer is pure parsing; it moves to `@seikou/bdmv`, which both import.

**Files:**
- Move: `packages/engine/src/decode/audio-frames.ts` → `packages/bdmv/src/codecs/audio-frames.ts` (add the SPDX line; it is original code)
- Move: `packages/engine/src/decode/audio-frames.test.ts` → `packages/bdmv/src/codecs/audio-frames.test.ts`
- Modify: every engine import of `./audio-frames` (`audio-decoder.ts`, `audio-decoder.test.ts`, `lossless.test.ts`, `wasm-audio.test.ts`) to `@seikou/bdmv/codecs/audio-frames`

**Interfaces:**
- Produces: `AudioFramer`, `AudioFrame`, `FramerKind` from `@seikou/bdmv/codecs/audio-frames`, `@internal`, unchanged.

- [ ] **Step 1:** `git mv` both files, fix the imports, mark the exports `@internal`.
- [ ] **Step 2:** Run `npx vitest run packages/bdmv packages/engine/src/decode tests/public-api.test.ts tests/documentation.test.ts` and `npm run typecheck`. Expected: PASS, the root barrels unchanged.
- [ ] **Step 3:** Commit: `refactor(bdmv): the audio framer lives in @seikou/bdmv`.

### Task 2: Matroska writer: any codec, decode-order video, codec-timed audio

**Files:**
- Modify: `packages/matroska/src/writer.ts`, `packages/matroska/README.md`, `packages/matroska/public-api.txt`
- Create: `packages/matroska/examples/write-matroska-remux.ts`
- Test: `packages/matroska/src/matroska.test.ts`

**Interfaces:**
- Produces (all public):
  - `VideoTrackInfo` gains `codecId?: string` (default `'V_AV1'`), `interlaced?: boolean` (writes FlagInterlaced 1 or 2), `displayWidth?: number`, `displayHeight?: number`, `colour?: MkvColour`.
  - `MkvColour { matrixCoefficients: number; transferCharacteristics: number; primaries: number; range: 1 | 2 }` (Matroska's Colour element; `range` 1 broadcast, 2 full).
  - `AudioTrackInfo` gains `codecId?: string` (default `'A_OPUS'`), `bitDepth?: number`; `codecPrivate`, `codecDelayNs` and `seekPreRollNs` become optional (written only when given).
  - `MkvAudioPacket = { data: Uint8Array } & ({ pts48: number; durationSamples: number } | { timeMs: number; durationNs: bigint })`; `MkvAudioTrack.packets` becomes `AsyncIterable<MkvAudioPacket>`. Opus callers keep passing `AudioPacket`, which is the first form.
  - Video packets with `timeMs` may come in decode order: timestamps need not increase. The first must still be a key frame.

- [ ] **Step 1: Failing tests** in `matroska.test.ts`, reading the result back with `readMatroska`:
  - `writes an H.264 track with its codec id, private data and colour`: video `{ codecId: 'V_MPEG4/ISO/AVC', codecPrivate: avcC, interlaced: false, displayWidth: 1920, displayHeight: 1080, colour: { matrixCoefficients: 1, transferCharacteristics: 1, primaries: 1, range: 1 } }` → the track's `codecId === 'V_MPEG4/ISO/AVC'`, CodecPrivate equal, FlagInterlaced 2, Colour children as given.
  - `keeps decode-order timestamps`: packets I@0, P@125, B@42, B@83 (key only on the first) → blocks read back in that order with those times, one cluster.
  - `writes FLAC and AC-3 tracks timed by timeMs`: audio `{ codecId: 'A_FLAC', codecPrivate: fLaC, bitDepth: 24, sampleRate: 48000, channels: 2 }` and `{ codecId: 'A_AC3', sampleRate: 48000, channels: 6 }` with packets `{ timeMs, durationNs }` → no CodecDelay or SeekPreRoll elements, BitDepth 24, blocks at the given times interleaved with the video, Segment duration = the latest `timeMs + durationNs`.
  - The existing AV1/Opus tests pass unchanged.
- [ ] **Step 2:** Run `npx vitest run packages/matroska`. Expected: the three new tests FAIL.
- [ ] **Step 3: Implement** in `writer.ts`. An audio packet's time is `timeMs` when present, else `audioMs(pts48)`; its end is `timeMs·10⁶ + durationNs`, else as now. Every non-Opus audio block is a SimpleBlock with the key-frame flag (each copied frame and FLAC frame decodes alone); DiscardPadding stays Opus-only.
- [ ] **Step 4:** Add the example (an H.264 track with one key frame and one FLAC packet, written to an in-memory sink), the README lines, `public-api.txt` (`MkvAudioPacket`, `MkvColour`), then `npm run devsite:model`.
- [ ] **Step 5:** Run `npx vitest run packages/matroska tests/public-api.test.ts tests/examples.test.ts tests/documentation.test.ts encoder/tests/mux encoder/tests/package`. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(matroska): tracks in any codec, decode-order video, audio timed in milliseconds`.

### Task 3: `avcC` and length-prefixed samples

**Files:**
- Create: `packages/bdmv/src/codecs/avcc.ts`, `packages/bdmv/src/codecs/avcc.test.ts`

**Interfaces:**
- Produces (`@internal`):
  - `avcDecoderConfig(sps: Uint8Array, pps: readonly Uint8Array[]): Uint8Array`: the AVCDecoderConfigurationRecord (ISO/IEC 14496-15 §5.3.3.1): version 1, profile, constraint flags and level from the SPS, `0xFF` (4-byte lengths), `0xE1`, the SPS, the PPS count and each PPS, each with a 16-bit length; for profile_idc 100, 110, 122 and 144 also `0xFC | chroma_format_idc`, `0xF8 | (bit_depth_luma − 8)`, `0xF8 | (bit_depth_chroma − 8)` and 0 SPS extensions (`readAvcSps`).
  - `avcSample(au: Uint8Array): Uint8Array`: the access unit's NAL units (`splitAnnexB`) each prefixed by its 4-byte big-endian length, leaving out access unit delimiters (type 9), filler (12) and MVC units (14, 15, 20).

- [ ] **Step 1: Failing tests:** `builds the record of a High profile SPS` (the SPS and PPS of `fixtures/synthetic/disc1`'s first IDR, read in the test with `analyzeAvc`) → `[1, 0x64, flags, level, 0xFF, 0xE1, …sps, 1, …pps, 0xFD, 0xF8, 0xF8, 0]` with the SPS's own flags and level; `builds the record of a Main profile SPS` (no extension bytes); `writes lengths and drops delimiters` (an AU of AUD, SPS, PPS, IDR slice, filler → three length-prefixed units).
- [ ] **Step 2:** Run `npx vitest run packages/bdmv/src/codecs/avcc.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement both functions.
- [ ] **Step 4:** Run the test. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(bdmv): the avcC record and length-prefixed H.264 samples`.

### Task 4: H.264 field pictures

Field-coded H.264 (PAFF) puts each field in its own access unit; the remux joins a frame's two fields into one block.

**Files:**
- Modify: `packages/bdmv/src/codecs/h264.ts` (`avcPictureOrder`), `packages/bdmv/src/codecs/h264.test.ts`

**Interfaces:**
- Produces: `avcPictureOrder(au, info)` also returns `field: 'top' | 'bottom' | null` from the first slice's `field_pic_flag` and `bottom_field_flag` (H.264 §7.3.3), null for a frame picture. `AvcOrderInfo` carries `frameMbsOnly` if it doesn't already.

- [ ] **Step 1: Failing test:** `reports the field of a field picture`: build a top-field and a bottom-field slice with `tests/helpers/` bit writers (or take two units from a 1080i x264 `--interlaced` stream made in the test with `ffmpeg`, skipped without it) → `'top'`, `'bottom'`; a progressive slice → `null`.
- [ ] **Step 2:** Run `npx vitest run packages/bdmv/src/codecs/h264.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement: after `frame_num`, read `field_pic_flag` when `frame_mbs_only_flag` is 0, then `bottom_field_flag`.
- [ ] **Step 4:** Run the test. Expected: PASS, other `h264` tests unchanged.
- [ ] **Step 5:** Commit: `feat(bdmv): an H.264 slice says which field it codes`.

### Task 5: Copying an episode's H.264

**Files:**
- Create: `encoder/src/remux/video-copy.ts`, `encoder/src/remux/cut.ts`, `encoder/src/remux/README.md` (the area's README, as each `encoder/src/*` area has)
- Test: `encoder/tests/remux/cut.test.ts`, `encoder/tests/remux/video-copy.test.ts`

**Interfaces:**
- Consumes: `EpisodePlan`, `Segment` (`plan/episodes.ts`), `M2tsReader`, `findEpBefore`/`findEpAfter`/`stcSpnRange` (as `disc/pgs.ts` uses them), `analyzeAvc`, `avcOrderInfo`/`avcPictureOrder` (Task 4), `avcDecoderConfig`/`avcSample` (Task 3), `readAvcSps`, `videoMs`, `MkvVideoPacket`/`VideoTrackInfo` (Task 2).
- Produces:
  - `interface CutUnit { frame: number; key: boolean; reference: boolean }` and `cutDecodeOrder<U extends CutUnit>(units: AsyncIterable<U>, start: number, end: number, where: () => string): AsyncGenerator<U>` in `cut.ts`.
  - `class RemuxCutError extends Error` (exit 2), message `Chapter <n> at <h:mm:ss.mmm> does not start on a key frame, so it can't be cut without re-encoding.`
  - `copyH264(plan: EpisodePlan): Promise<{ track: VideoTrackInfo; packets: AsyncIterable<MkvVideoPacket> }>` in `video-copy.ts`.

`cutDecodeOrder` is the cut rule of spec §5.2, for one segment, streaming:

```
skip units until one with frame == start; it must be key, else throw RemuxCutError(where())
(no unit with frame == start before one with frame > start: also RemuxCutError)
after it:
  a unit with frame < start            → drop (a leading picture of the start key frame)
  a key unit with frame >= end         → stop
  a unit with frame >= end             → hold
  a unit with frame in [start, end)    → yield the held units (a kept picture needs them), then it
at the end of input                    → drop the held units
```

`copyH264` reads each segment's clip from the EP entry at or before its first frame to the one after its end (as `readSegmentPes` in `disc/pgs.ts`, without the 10 s lead), on the item's `videoPid`. Each video PES is one access unit; its frame is `round(fold(pts − segment.videoFirstPts90) / frame90)`. Field pictures: a top and a bottom field in a row become one unit (bytes joined, the first field's PTS). The cut runs per segment; the units then get `index` in decode order across segments and `timeMs = videoMs(framesBefore + frame − videoFrames[0])`, so blocks sit on the same millisecond grid as chapters, subtitles and an encode's frames. `track` comes from the first key unit: `codecId 'V_MPEG4/ISO/AVC'`, `codecPrivate = avcDecoderConfig(...)`, size and frame rate from `plan.video`, `interlaced` from the SPS, display size from the SAR (width × sarW / sarH, height kept), `colour` from the VUI when present.

- [ ] **Step 1: Failing tests for the cut** (`cut.test.ts`, units given as arrays; `I`/`P`/`B` set `key`/`reference`):
  - `cuts a closed GOP exactly`: I0 P3 B1 B2 P6 B4 B5 I7, start 0, end 7 → I0 P3 B1 B2 P6 B4 B5.
  - `drops leading pictures`: I3 B1 B2 P6 B4 B5, start 3 → I3 P6 B4 B5.
  - `keeps a trailing reference a kept picture needs`: I0 P3 B1 B2 P6 B4 B5 I9, end 5 → I0 P3 B1 B2 P6 B4 (P6 held, then yielded before B4; B5 dropped).
  - `drops trailing pictures nothing kept needs`: I0 P3 B1 B2 P6, end 3 → I0 P3 B1 B2 (P3 is held, then yielded before B1, which needs it; P6 is held and dropped at the end of input).
  - `refuses a start that is not a key frame`: P0 at start 0 → throws `RemuxCutError` with the `where()` text.
- [ ] **Step 2:** Run `npx vitest run --project encoder encoder/tests/remux/cut.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `cut.ts`.
- [ ] **Step 4:** Run it. Expected: PASS.
- [ ] **Step 5: Failing test for the copy** (`video-copy.test.ts`, on `encoder/fixtures/disc1`, episodes `1-2,3-` planned with `planEpisodes`): `copies every planned frame on the planned grid`: for each episode, the packet count equals `plan.frameCount`, the first is key at 0 ms, each `timeMs` is a value of `videoMs(i)` for some i in `[0, frameCount)` and every such value occurs once, and the track's CodecPrivate starts with `[1, 0x64]` or the fixture's own profile. A second test, `refuses a chapter that is not a key frame`, plans a range starting one frame after a key frame with `planRanges` and expects `RemuxCutError`.
- [ ] **Step 6:** Run it. Expected: FAIL (module missing).
- [ ] **Step 7:** Implement `copyH264`. If `disc1`'s chapters turn out not to fall on key frames, rebuild the fixture with key frames at its chapter marks (its builder in `scripts/`) and say so in `encoder/fixtures/README.md`, rather than weakening the test.
- [ ] **Step 8:** Run both test files. Expected: PASS.
- [ ] **Step 9:** Commit: `feat(encoder): copy an episode's H.264 from the disc`.

### Task 6: LPCM to FLAC

**Files:**
- Create: `encoder/src/mux/ogg-flac.ts`
- Modify: `encoder/src/pipeline/chain.ts` (`flacChain`, `ToolPaths.flac`), `encoder/src/tools.ts` (`findTools(env, { remux })`), `encoder/tests/helpers/tools.ts` (`remuxToolPaths()`), `encoder/src/pipeline/vpy.ts` only if the bit depth needs it (Step 5)
- Test: `encoder/tests/mux/ogg-flac.test.ts`, `encoder/tests/pipeline/flac-chain.test.ts`

**Interfaces:**
- Produces:
  - `readOggFlac(stream: Readable): Promise<{ codecPrivate: Uint8Array; sampleRate: number; channels: number; bitDepth: number; packets: AsyncIterable<MkvAudioPacket> }>`: the Ogg FLAC mapping's first packet (`0x7F 'FLAC'`, version, header count, `fLaC`, STREAMINFO), the metadata packets, then one FLAC frame per packet. `codecPrivate` is `fLaC` + STREAMINFO with the last-metadata-block bit set. Each packet is `{ timeMs: round(samplesBefore·1000/rate), durationNs: samples·10⁹/rate }`, the frame's sample count from its header's block-size code (FLAC format §9.1.6; codes 6 and 7 read the 8- or 16-bit value at the header's end). Reuses `ogg.ts`'s page and packet reassembly (export it from there rather than copy it).
  - `flacChain(tools: ToolPaths, scriptPath: string, expected: WavExpectation): Chain`: `vspipe script - -c wav | guardWav | flac --ogg --best --ignore-chunk-sizes --silent -o - -`.
  - `findTools(env, { remux: true })` needs `vspipe` and `flac` (override `ENCODING_TOOLS_FLAC`), not SvtAv1EncApp or opusenc; `ToolsError` names `brew install flac` when it is the one missing.

- [ ] **Step 1: Failing tests:** `ogg-flac.test.ts`: `reads STREAMINFO and frames from flac's Ogg output` (run `flac --ogg` on a 1 s 48 kHz stereo 16-bit WAV from `tests/helpers/wav.ts`, skipped without `flac`) → `sampleRate 48000`, `channels 2`, `bitDepth 16`, packet times strictly increasing from 0, the summed durations equal to 1 s exactly. `flac-chain.test.ts`: `keeps 24-bit depth` — the audio script of `encoder/fixtures/disc1`'s first episode through `flacChain` gives `bitDepth` equal to the stream's LPCM bit depth (read from the clip's LPCM header in the test), and a total sample count equal to the plan's `samples` range.
- [ ] **Step 2:** Run `npx vitest run --project encoder encoder/tests/mux/ogg-flac.test.ts encoder/tests/pipeline/flac-chain.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `readOggFlac`, `flacChain`, the tool lookup.
- [ ] **Step 4:** Run the tests. Expected: `ogg-flac` PASS.
- [ ] **Step 5:** If `keeps 24-bit depth` fails because vspipe writes 24-bit samples in 32-bit containers, fix it at the source, in this order of preference: a vspipe or BestSource option that writes 24-bit WAV; else `flac`'s raw input (`--force-raw-format --endian=little --sign=signed --bps=24 --channels=N --sample-rate=R`) fed by a guard stage that packs the 32-bit samples down to 24. Record which one in `pipeline/README.md`.
- [ ] **Step 6:** Run the tests. Expected: PASS.
- [ ] **Step 7:** Commit: `feat(encoder): LPCM as FLAC through flac's Ogg output`.

### Task 7: Copying AC-3, E-AC-3 and DTS

**Files:**
- Create: `encoder/src/remux/audio-copy.ts`
- Test: `encoder/tests/remux/audio-copy.test.ts`

**Interfaces:**
- Consumes: `AudioFramer` (Task 1), the segment reading of Task 5 (share its clip-range reader: move `openClip` and the EP-range lookup from `disc/pgs.ts` into `encoder/src/disc/clip-range.ts` and use it from all three).
- Produces:
  - `COPIED_AUDIO: ReadonlyMap<number, { kind: FramerKind; codecId: string }>`: `0x81 → ac3 / A_AC3`, `0x84 → eac3 / A_EAC3`, `0x82 → dts / A_DTS`.
  - `copyAudio(plan: EpisodePlan, trackIndex: number, codingType: number): Promise<{ codecId: string; packets: AsyncIterable<MkvAudioPacket> }>`.

Each frame's time on the episode is `segmentStartMs + (framePts − videoStart)/90` ms, where `videoStart` is the PTS of the segment's first frame; a frame is kept when its start falls in the segment's planned span (`[0, (videoFrames[1] − videoFrames[0]) · frame duration)`). At a clip boundary a frame whose time is before the previous kept frame's end is dropped. `timeMs` is rounded to the nearest; `durationNs = samples · 10⁹ / 48000`. The framer's `dts` kind drops DTS-HD extension substreams, so stage 1 copies only coding type 0x82 (DTS without an extension).

- [ ] **Step 1: Failing tests** on `encoder/fixtures/disc3` (AC-3 `0x1101`, DTS `0x1103`): `copies AC-3 frames inside the episode` → every packet's `timeMs` in `[0, durationMs)`, times increasing, the first within 32 ms of 0 and the last ending within 32 ms of the episode's end; the same for DTS within 11 ms; `drops an overlapping frame at a clip boundary` on a two-clip plan built in the test from `disc1`-style fixtures with an AC-3 stream (or a unit test of the boundary step given frame lists, when no two-clip AC-3 fixture exists).
- [ ] **Step 2:** Run `npx vitest run --project encoder encoder/tests/remux/audio-copy.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement, moving the clip-range reader out of `pgs.ts` (its tests must still pass).
- [ ] **Step 4:** Run `npx vitest run --project encoder encoder/tests/remux encoder/tests/disc`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(encoder): copy AC-3, E-AC-3 and DTS frames into a remux`.

### Task 8: Release names, extras labels and the folder

**Files:**
- Create: `encoder/src/remux/release.ts`
- Modify: `encoder/src/plan/episode-info.ts` (`extras`), its tests
- Test: `encoder/tests/remux/release.test.ts`, `encoder/tests/plan/episode-info.test.ts`

**Interfaces:**
- Produces:
  - `EpisodeInfo.extras?: Readonly<Record<string, string>>`: first playlist chapter of a group → its extra label. `parseEpisodeInfo` accepts labels matching `^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$` and refuses others with `EpisodeInfoError('bad-info')`. Files without the key read as no extras.
  - `interface ReleaseTokens { e: number | null; res: string; video: string; audio: string }`.
  - `releaseTokens(plan: EpisodePlan, audio: readonly SelectedAudio[], episodeNumber: number | null): ReleaseTokens`: `res` from `plan.video.height` (`2160p`, `1080p`, `720p`, `576p`, `480p`; `i` in place of `p` when interlaced), `video` `'H.264'`, `audio` from the first stream: LPCM `FLAC`, AC-3 `DD`, E-AC-3 `DDP`, DTS `DTS`, then channels (`1.0`, `2.0`, `5.1` for 6, `7.1` for 8).
  - `checkReleasePart(text: string, what: 'release' | 'tail' | 'label'): void`: refuses empty text, `/`, `\`, `..`, and the characters `: * ? " < > |` (exit 2, `UsageError`-style message naming `what`); the tail may contain only the tokens `{res}`, `{video}`, `{audio}`.
  - `fillTail(tail: string, t: ReleaseTokens): string`.
  - `releasePaths(o: { outDir: string; base: string; tail: string; tokens: ReleaseTokens; extra: string | null; folderTokens: ReleaseTokens }): Promise<{ folder: string; file: string }>`: folder `<outDir>/<base>.<fillTail(tail, folderTokens)>`, unless it doesn't exist and exactly one folder in `outDir` starts with `<base>.`, which is then used; file `<folder>/<base>E<e padded to 2>.<tail>.mkv`, or for an extra `<folder>/Extras/<base>.<label>.<tail>.mkv`. An episode that is not an extra and has `e === null` throws the exit-2 error `Episode <n> has no episode number on the Episodes page.`

- [ ] **Step 1: Failing tests:** `release.test.ts`: `names an episode, an extra and the folder` (`Lantern.Road.S02`, tail `{res}.BluRay.Remux.{audio}.{video}-grp`, tokens `{e: 1, res: '1080p', video: 'H.264', audio: 'FLAC2.0'}` → `Lantern.Road.S02.1080p.BluRay.Remux.FLAC2.0.H.264-grp/Lantern.Road.S02E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv` and `…/Extras/Lantern.Road.S02.NCOP1.1080p…-grp.mkv`); `adds extras to the existing release folder` (a temp `outDir` holding `Lantern.Road.S02.1080p.BluRay.Remux.FLAC2.0.H.264-grp/` with an episode file in it; an extras job whose own tokens give `DD2.0` → its file goes in that folder's `Extras/`, and the episode file is untouched); `refuses an unknown tail token` (`{n}`); `refuses a slash in the release base`; `names 1080i and 5.1`; `refuses an episode without a number`. `episode-info.test.ts`: `keeps extra labels` and `refuses a label with a dot`.
- [ ] **Step 2:** Run `npx vitest run --project encoder encoder/tests/remux/release.test.ts encoder/tests/plan/episode-info.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run them. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(encoder): release names, extra labels and the release folder`.

### Task 9: `muxPlan`, `remuxPlan` and remuxing episodes

**Files:**
- Create: `encoder/src/mux/plan-mux.ts`, `encoder/src/remux/remux.ts`
- Modify: `encoder/src/encode.ts` (`encodePlan` on top of `muxPlan`; `encodeEpisodes` gains the remux branch), `encoder/src/mux/episode-tags.ts` (`remux` flag)
- Test: `encoder/tests/encode.test.ts` (unchanged, must still pass), `encoder/tests/remux/remux.test.ts`

**Interfaces:**
- Consumes: Tasks 5 to 8.
- Produces:
  - `interface PlanSources { chains: Chain[]; tracks: () => Promise<{ video: VideoTrackInfo; videoPackets: AsyncIterable<MkvVideoPacket>; audio: Omit<MkvAudioTrack, keyof TrackLabel>[] }> }` and `muxPlan(o: PlanMuxOptions, start: (tmp: string) => Promise<PlanSources>, onEvent): Promise<void>` in `plan-mux.ts`: everything `encodePlan` does today after writing its scripts (chain failure handling, abort, `.partial` and rename, progress, temp folder removal), moved, not changed. `PlanMuxOptions` is `PlanEncodeOptions` without the SVT-AV1 and Opus fields.
  - `encodePlan` keeps its signature and behaviour, building the SVT-AV1 and opusenc sources.
  - `remuxPlan(o: PlanMuxOptions, onEvent): Promise<void>` in `remux.ts`: video from `copyH264`; each `o.audio[i]` with coding type 0x80 through `buildAudioScript` + `flacChain` + `readOggFlac`; 0x81, 0x82, 0x84 through `copyAudio`.
  - `checkRemuxable(plan: EpisodePlan, audio: readonly SelectedAudio[]): void` in `remux.ts`: throws exit-2 `RemuxUnsupportedError` before anything is written: `Remux doesn't support <HEVC|MPEG-2|VC-1> video yet.`, `Remux doesn't copy <Dolby TrueHD|DTS-HD> audio yet (stream PID 0x1102).`
  - `EncodeOptions` gains `remux?: { base: string; tail: string; extras: Readonly<Record<number, string>> }` (episode number in the list → label, overriding `episodeInfo.extras`). With it, `encodeEpisodes` checks every episode with `checkRemuxable` and `releasePaths` before the first is written, writes with `remuxPlan` to the release paths, and tags `SEIKOU_REMUX=1` beside the usual tags; `crf`, `preset`, `filmGrain`, `extraSvtArgs`, `opusBitrate`, `namePattern` and `webDir` are ignored (the CLI refuses them).

- [ ] **Step 1:** Move `encodePlan`'s muxing into `muxPlan`; run `npx vitest run --project encoder encoder/tests/encode.test.ts encoder/tests/encode-fonts.test.ts`. Expected: PASS, no test changed.
- [ ] **Step 2: Failing tests** in `remux.test.ts` (skipped without `vspipe`, BestSource or `flac`):
  - `remuxes disc1 into a release folder`: `encodeEpisodes` on `encoder/fixtures/disc1`, episodes `1-2,3-`, `remux: { base: 'Lantern.Road.S01', tail: '{res}.BluRay.Remux.{audio}.{video}-grp', extras: { 2: 'NCOP1' } }`, episode info giving episode 1 the number 1 → files `Lantern.Road.S01.<res>.BluRay.Remux.FLAC2.0.H.264-grp/Lantern.Road.S01E01.….mkv` and `…/Extras/Lantern.Road.S01.NCOP1.….mkv`; read back with `readMkv`: tracks `V_MPEG4/ISO/AVC` then `A_FLAC`, video block count equal to each plan's `frameCount`, chapters as planned, tags include `SEIKOU_REMUX=1` and `SEIKOU_DISC_KEY`.
  - `copies AC-3 and DTS beside FLAC`: `disc3` with its LPCM, AC-3 and DTS streams chosen (a record or `selectAudio` default minus TrueHD) → `A_FLAC`, `A_AC3`, `A_DTS`.
  - `refuses streams stage 1 does not copy`: `disc3` with every stream → `RemuxUnsupportedError` naming PID 0x1102, and no file or folder created in `outDir`.
  - `keeps an earlier remux when one fails`: a fake `flac` from `encoder/tests/fake-bin` that exits 1 → the error is the chain's, no `.partial` left, an existing file of the same name untouched.
- [ ] **Step 3:** Run `npx vitest run --project encoder encoder/tests/remux/remux.test.ts`. Expected: FAIL.
- [ ] **Step 4:** Implement `remuxPlan`, `checkRemuxable` and the `encodeEpisodes` branch.
- [ ] **Step 5:** Run `npx vitest run --project encoder`. Expected: PASS.
- [ ] **Step 6:** Commit: `feat(encoder): remux episodes into a release folder`.

### Task 10: The command line, documentation and changelog

**Files:**
- Modify: `encoder/src/cli.ts`, `encoder/tests/cli.test.ts`, `encoder/README.md`, `encoder/src/remux/README.md`, `CHANGELOG.md`, `encoder/docs/superpowers/specs/2026-12-07-remux-design.md` (§6.3: `--extras`)

**Interfaces:**
- Consumes: `EncodeOptions.remux` (Task 9), `checkReleasePart` (Task 8), `findTools(env, { remux })` (Task 6).
- Produces: `encode <disc> --playlist ID --episodes SPEC --remux --release BASE [--tail TAIL] [--extras N=LABEL,…] --out DIR [--only LIST] [--no-subtitles] [--no-pgs] [--cache DIR]`. `--tail` defaults to `{res}.BluRay.Remux.{audio}.{video}`. `--extras` takes episode numbers of `--episodes` (`2=NCOP1,3=NCED1`) and overrides the Episodes page's labels for this run. `--remux` without `--release`, or with `--crf`, `--preset`, `--film-grain`, `--svt-args`, `--opus-bitrate`, `--name`, `--nas` or `--web`, is exit 2 naming the option; `--out` is required with `--remux`.

- [ ] **Step 1: Failing tests** in `cli.test.ts`, following its existing style (fake tools, exit codes): `--remux needs --release` (2), `--remux refuses --crf` (2, message names `--crf`), `--remux refuses --nas` (2), `--extras with an episode not in the list` (2), `--remux finds flac, not SvtAv1EncApp` (with only `vspipe` and `flac` on PATH, the missing-tools exit 3 does not happen), and an end-to-end `--remux` on `disc1` printing each written path (skipped without the tools).
- [ ] **Step 2:** Run `npx vitest run --project encoder encoder/tests/cli.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the options in `run()` and the usage text.
- [ ] **Step 4:** Run `npx vitest run --project encoder encoder/tests/cli.test.ts`. Expected: PASS.
- [ ] **Step 5:** Document: the encoder README's Usage, a "Remuxes" section (what a remux holds, the release layout, the tokens, extras, what stage 1 refuses, `brew install flac`, and writing straight to the NAS by pointing `--out` at its share mounted over SMB), Exit codes; `encoder/src/remux/README.md` (the area, as other areas' READMEs are written); the spec's §6.3 line for `--extras`; under `## Unreleased` in `CHANGELOG.md`: "**Encoder remuxes:** the encoder can make remuxes, the disc's video and audio copied (LPCM as FLAC) with the chosen subtitles, fonts and chapter names, named and laid out as a release folder with its extras."
- [ ] **Step 6:** Run `npx vitest run --project encoder`, `npx vitest run tests/documentation.test.ts tests/public-api.test.ts tests/examples.test.ts`, `npm run typecheck` and `npm run licence-check`. Expected: all PASS.
- [ ] **Step 7:** Commit: `feat(encoder): --remux on the command line`.

### Task 11: Check against a real disc

- [ ] **Step 1:** With the owner's agreement, remux one episode and one creditless opening of a disc the owner already has a remux of (a disc of the owner's library, through `fixtures/local/` or `nas:<key>`), into a scratch folder outside the repo.
- [ ] **Step 2:** Compare with the owner's existing remux of the same episode: track list, codecs, FLAC bit depth, frame count (`ffprobe -count_packets` on both), chapter times, the first and last frame's timestamps. Report differences to the owner; never write names of the disc into the repo or commit messages.
- [ ] **Step 3:** Play the result in mpv or VLC from the start, across a chapter, and at the end: no broken frames at the start, subtitles in place.
