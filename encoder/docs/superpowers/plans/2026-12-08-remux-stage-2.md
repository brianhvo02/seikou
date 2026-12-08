# Encoder Remux, Stage 2: HEVC, Dolby Vision, TrueHD and DTS-HD — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `seikou-encode encode <disc> … --remux` copies HEVC video (HDR10 metadata kept, a UHD disc's Dolby Vision enhancement layer merged into the one video track), Dolby TrueHD (Atmos included) and DTS-HD (MA, HRA, DTS:X) as they are, and names them as release names do.

**Architecture:** Stage 1 (main 78037278) built the remux on `remuxPlan` (`encoder/src/remux/remux.ts`): `copyH264` for video, `copyAudio` for AC-3/E-AC-3/DTS, the FLAC chain for LPCM, `releaseTokens`/`releasePaths` for names, `checkRemuxable` refusing everything else. Stage 2 widens each piece: an HEVC path beside the H.264 one in the video copy (both feeding `cutDecodeOrder`), a Dolby Vision merger over the HEVC units, TrueHD and DTS-HD rules in the audio copy, and new tokens. The Matroska writer gains HDR mastering metadata and a BlockAdditionMapping for `dvcC`.

**Tech Stack:** TypeScript (strict, `verbatimModuleSyntax`), Vitest, `@seikou/bdmv` (M2TS reader, CLPI, codecs), `@seikou/matroska` writer; fixtures built with ffmpeg and x265 through `tests/helpers/` and `scripts/`.

**Spec:** `encoder/docs/superpowers/specs/2026-12-07-remux-design.md` (§4.2 tracks, §5.2 video including Dolby Vision, §5.3 audio, §5.4 writer, §6.2 tokens). Stage 1's plan: `encoder/docs/superpowers/plans/2026-12-07-remux-stage-1.md`.

## Global Constraints

- No ffmpeg, MKVToolNix or `dovi_tool` at run time: the encoder reads discs with `@seikou/bdmv` and writes with `@seikou/matroska`. Fixture builders may use ffmpeg and x265, as today.
- `@seikou/matroska` stays free of `node:` and `Buffer` (`no-node.test.ts`); its `public-api.txt`, README and examples follow any public change (`npm run devsite:model` before tests).
- New files carry `SPDX-License-Identifier: LGPL-3.0-or-later`. Header parsers are written from the format specifications (ITU-T H.265, ETSI TS 102 114 for DTS, Dolby's TrueHD/MLP and Dolby Vision bitstream documents as published, the Matroska codec mappings), never copied from FFmpeg, libdovi or MakeMKV. A file that is derived from one keeps that upstream's licence with a "Derived from" line and a NOTICE entry.
- Every export has a doc comment; comments never name planning history (task numbers, rulings, stage numbers).
- Public repo: made-up names only (Lantern.Road, group `grp`); the owner's titles and disc names never enter the repo.
- Codec ids (spec §4.2): `V_MPEGH/ISO/HEVC`, `A_TRUEHD`, `A_DTS` (DTS-HD MA, HRA and plain DTS alike).
- `{audio}` tokens (spec §5.3, the owner's choice: what most release names in the owner's library write, tag by tag): `FLAC2.0`, `TrueHD.5.1`, `TrueHD.7.1`, `TrueHD.Atmos.7.1`, `DTS-HD.MA.5.1`, `DTS-HD.HRA.5.1`, `DTS-X.7.1`, `DTS.5.1`, `DD.5.1`, `DDP5.1`, `DDP5.1.Atmos`. FLAC and DDP join the channels to the codec; every other codec puts a dot before them. Atmos comes before the channels for TrueHD and after them for DDP. `{video}` (spec §6.2): `HEVC`, `HDR10.HEVC`, `DV.HDR10.HEVC`.
- MPEG-2 and VC-1 stay refused: `Remux doesn't support MPEG-2 video yet.` (or VC-1), exit 2.
- A user-facing change extends the `**Encoder remuxes:**` line under `## Unreleased` in `CHANGELOG.md`.

## Review Focus

1. A UHD disc whose enhancement layer sits in its own clip on a playlist sub-path, not on PID 0x1015 of the main clip: the remux must still find and merge it (spec §5.2 calls this out). Test in Task 5 (`finds the enhancement layer on a sub-path`).
2. A TrueHD stream whose planned start falls between major syncs: the episode must start at the next major sync and its first block's timestamp must say so, never a minor frame a decoder can't start on. Test in Task 6 (`starts at the first major sync`).
3. An episode spanning two clips with TrueHD: no audio drift, and never a major-sync frame dropped at the join. Test in Task 6 (`joins two clips without dropping a major sync`).
4. An enhancement layer with a missing or extra unit: refused naming the time, nothing written. Test in Task 5 (`refuses a missing enhancement unit`).
5. An HDR10 disc with no mastering SEI in its first units: the track is still tagged PQ/BT.2020 from the VUI, and the mastering element is simply left out, never written as zeros. Test in Task 3 (`leaves out mastering it can't read`).

---

### Task 1: HEVC records and unit info in `@seikou/bdmv`

**Files:**
- Create: `packages/bdmv/src/codecs/hvcc.ts`, `packages/bdmv/src/codecs/hvcc.test.ts`
- Modify: `packages/bdmv/src/codecs/hevc.ts` (unit info), `packages/bdmv/src/codecs/hevc.test.ts`, `packages/engine/src/element/fmp4.ts` (import the moved builder; its output must not change), `packages/bdmv/README.md`, `packages/bdmv/NOTICE` only if a file is derived

**Interfaces:**
- Produces (internal, imported as `@seikou/bdmv/codecs/hvcc` and `@seikou/bdmv/codecs/hevc`, like `avcc`):
  - `hevcDecoderConfig(vps: Uint8Array, sps: Uint8Array, pps: readonly Uint8Array[], sei?: readonly Uint8Array[]): Uint8Array` — the `hvcC` record (ISO/IEC 14496-15 §8.3.3), arrays in the order VPS, SPS, PPS, then prefix SEI when given; `lengthSizeMinusOne` 3. Moved from the private `hvcC` in `fmp4.ts`, which now calls it.
  - `hevcSample(data: Uint8Array): Uint8Array` — Annex B to 4-byte length-prefixed NAL units, dropping access unit delimiters (type 35); parameter sets repeated in-band stay, as `avcSample` keeps SPS/PPS.
  - `interface HevcUnitInfo { key: boolean; leading: 'rasl' | 'radl' | null; reference: boolean; vps: Uint8Array | null; sps: Uint8Array | null; pps: Uint8Array[]; prefixSei: Uint8Array[]; data: Uint8Array }` and `hevcUnitInfo(annexB: Uint8Array): HevcUnitInfo`: `key` when the first VCL NAL is IRAP (types 16–23); `leading` for types 8/9 (RASL) and 6/7 (RADL); `reference` false only for the sub-layer non-reference types (0, 2, 4, 6, 8, 10, 12, 14) at the highest temporal layer the stream uses, else true (taken as a reference when unsure, as the H.264 path does).

- [ ] **Step 1: Failing tests** in `hvcc.test.ts`: `builds the same hvcC the element path built` (on `fixtures/synthetic/disc-hdr`'s first access unit: `hevcDecoderConfig` equals the bytes `fmp4.ts`'s builder gave before the move — capture them in the test from the old function before deleting it); `length-prefixes every NAL unit`. In `hevc.test.ts`: `marks IRAP units as keys` and `marks leading pictures` (disc-hdr's units: the first is key, no RASL in a closed-GOP x265 stream; a hand-built CRA+RASL pair gives `leading: 'rasl'`).
- [ ] **Step 2:** Run `npx vitest run packages/bdmv/src/codecs packages/engine/src/element`. Expected: FAIL (missing exports).
- [ ] **Step 3:** Implement; move the builder; `fmp4.test.ts` must pass unchanged.
- [ ] **Step 4:** Run the same command, then `npm run devsite:model && npx vitest run tests/public-api.test.ts tests/examples.test.ts tests/documentation.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(bdmv): HEVC decoder configuration records and unit info`.

### Task 2: HDR mastering metadata and block addition mappings in the writer

**Files:**
- Modify: `packages/matroska/src/writer.ts`, `packages/matroska/src/matroska.test.ts`, `packages/matroska/README.md`, `packages/matroska/examples/write-matroska-remux.ts`, `packages/matroska/public-api.txt` if a new type is exported

**Interfaces:**
- Produces:
  - `MkvColour` gains `mastering?: { primaries: { rx: number; ry: number; gx: number; gy: number; bx: number; by: number; wx: number; wy: number }; maxLuminance: number; minLuminance: number }` (CIE 1931 xy as floats, luminance in cd/m²) and `maxCll?: number`, `maxFall?: number`, written as MasteringMetadata (RFC 9559 §5.1.4.1.28.13–23), MaxCLL and MaxFALL.
  - `VideoTrackInfo.blockAdditionMappings?: readonly { idType: number; idName?: string; extraData: Uint8Array }[]`, written as BlockAdditionMapping elements in the TrackEntry (BlockAddIDType as the FourCC number, e.g. `0x64766343` for `dvcC`; BlockAddIDExtraData). When given, the TrackEntry also carries MaxBlockAdditionID 0 (the additions are in-band, as MakeMKV writes them).

- [ ] **Step 1: Failing tests:** `writes mastering metadata and light levels` (write then `readMkv`/raw element walk: the IDs and values round-trip, floats as 4-byte EBML floats); `writes a dvcC block addition mapping`; `leaves both out when not given` (an existing AV1/Opus write is byte-identical to before).
- [ ] **Step 2:** Run `npx vitest run packages/matroska`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npx vitest run packages/matroska`, `npm run devsite:model`, `npx vitest run tests/public-api.test.ts tests/examples.test.ts tests/documentation.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(matroska): HDR mastering metadata and block addition mappings`.

### Task 3: HEVC video copy

**Files:**
- Modify: `encoder/src/remux/video-copy.ts` (an HEVC reader beside the H.264 one; `copyH264` becomes `copyVideo`), `encoder/src/remux/remux.ts` (call site), `encoder/src/remux/README.md`
- Test: `encoder/tests/remux/video-copy.test.ts`

**Interfaces:**
- Consumes: Task 1 (`hevcUnitInfo`, `hevcDecoderConfig`, `hevcSample`), Task 2 (`MkvColour.mastering`, `maxCll`, `maxFall`), `readHdrSei` (`@seikou/bdmv/codecs/hdr-sei`), the existing `cutDecodeOrder`.
- Produces: `copyVideo(plan: EpisodePlan, firstFrameUs: number): Promise<{ track: VideoTrackInfo; packets: AsyncIterable<MkvVideoPacket>; hdr: 'sdr' | 'hdr10' }>` for coding types 0x1b (H.264, as `copyH264` today) and 0x24 (HEVC: `V_MPEGH/ISO/HEVC`, `hvcC` with the first key unit's VPS/SPS/PPS and its prefix SEI, colour from the SPS VUI, mastering and light levels from the first key unit's SEI when present). `hdr` is `hdr10` when the transfer is PQ (16). `copyH264` is removed; its callers use `copyVideo`. RASL units at an episode's first key frame are dropped (they reference the GOP before); RADL are kept.

- [ ] **Step 1: Failing tests** on `fixtures/synthetic/disc-hdr` (HEVC HDR10) and `disc-hevc-sdr`: `copies HEVC video` (codec id, `hvcC` equals `hevcDecoderConfig` of the stream's first parameter sets, packet count equals the plan's `frameCount`, every packet length-prefixed, first packet key); `tags HDR10 from the VUI` (`colour` 9/16/9, `hdr: 'hdr10'`); `leaves out mastering it can't read` (units with the SEI removed → no `mastering`, colour still PQ); `keeps SDR HEVC as SDR` (`disc-hevc-sdr`: colour 1/1/1, `hdr: 'sdr'`). The existing H.264 tests pass unchanged through `copyVideo`.
- [ ] **Step 2:** Run `npx vitest run --project encoder encoder/tests/remux/video-copy.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Keep one cut path: both readers yield `RawUnit`s with `frame`, `key`, `reference`; HEVC never yields field units.
- [ ] **Step 4:** Run `npx vitest run --project encoder encoder/tests/remux`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(encoder): remux copies HEVC video with its HDR10 metadata`.

### Task 4: A synthetic disc for HD remuxes

**Files:**
- Create: `scripts/make-remux-hd-disc.ts`, `fixtures/synthetic/disc-remux-hd/` (generated, committed), `tests/helpers/dts-hd-units.ts`, `tests/helpers/dolby-vision-units.ts`
- Modify: `tests/helpers/synthetic-disc.ts` (a second video stream on PID 0x1015 and a sub-path clip, if not already possible), `package.json` (`fixture:synthetic` runs the new script), `fixtures/synthetic/README.md` or the script header (what the disc holds)

**Interfaces:**
- Produces a disc, made-up content, 2 s clips at 1920×1080 24 fps, x265 Main10 PQ:
  - Playlist `00000`: two play items (clips `00001`, `00002`), chapters every second, HEVC base layer on 0x1011 with a Dolby Vision enhancement layer on 0x1015 in the same clips; audio TrueHD 5.1 with its AC-3 stream on 0x1100 (ffmpeg `truehd` encoder, as `scripts/make-audio-disc.ts` does), DTS-HD MA 5.1 on 0x1101, plain DTS 5.1 on 0x1102.
  - Playlist `00001`: one play item on clip `00003` whose enhancement layer is in clip `00004`, named by a sub-path.
- `dtsHdUnits(coreFrames: readonly Uint8Array[], o: { lossless: boolean; channels: number; lfe: boolean; dtsx?: boolean }): Uint8Array[]` — each core frame followed by a hand-built extension substream (sync 0x64582025) whose asset descriptor gives the total channel count, the speaker mask, and an XLL (lossless) or XBR (HRA) extension; `dtsx` adds the DTS:X marker the copy detects (Task 7). The payloads after the headers are filler: the copy never decodes them.
- `dolbyVisionEl(baseUnits, o: { missing?: number[]; extra?: number[] })` — an enhancement layer: one x265-encoded unit per base unit, same PTS, each carrying a hand-built RPU NAL (type 62); `missing`/`extra` make broken streams for the refusal tests (kept off the committed disc; tests build them in memory).

- [ ] **Step 1:** Write the builders and the script; run `npx tsx scripts/make-remux-hd-disc.ts fixtures/synthetic/disc-remux-hd`.
- [ ] **Step 2:** Check: `npm run seikou-encode -- plan fixtures/synthetic/disc-remux-hd` lists both playlists with the streams above; `npx vitest run packages/bdmv` and the player's fixture tests still pass (no other disc changed — `git status fixtures/synthetic` shows only the new folder).
- [ ] **Step 3:** Commit: `test: a synthetic disc with HEVC, a Dolby Vision layer, TrueHD and DTS-HD`.

### Task 5: Dolby Vision in the one video track

**Files:**
- Create: `encoder/src/remux/dolby-vision.ts`, `encoder/tests/remux/dolby-vision.test.ts`
- Modify: `encoder/src/remux/video-copy.ts` (HEVC path merges the layer when present), `encoder/src/plan/episodes.ts` or the probe (where a segment learns its enhancement-layer PID and clip), `encoder/src/remux/README.md`

**Interfaces:**
- Consumes: Task 3 (`copyVideo` HEVC path), Task 2 (`blockAdditionMappings`), Task 4 (disc).
- Produces:
  - `Segment.enhancementLayer?: { m2tsPath: string; pid: number } | null` (from the play item's clip CLPI listing HEVC on PID 0x1015, else a sub-path whose clip's CLPI lists HEVC on 0x1015 and whose play item times cover the main item's).
  - `mergeEnhancement(base: AsyncIterable<RawUnit>, el: AsyncIterable<{ pts90: number; data: Uint8Array }>, where: (pts90: number) => string): AsyncGenerator<RawUnit>` — each base unit followed by its enhancement unit's NAL units: RPU NALs (type 62) kept as they are, every other EL NAL wrapped as one NAL of type 63 (header `0x7e 0x01`) holding the EL NAL, as MakeMKV and `dovi_tool` lay out dual-layer Dolby Vision. Pairing is by PTS; a base unit without an EL unit, or an EL unit without a base unit, throws `RemuxUnsupportedError` `Dolby Vision enhancement layer is missing a picture at <where>.` (or `has a picture with no base picture at`).
  - `dolbyVisionConfig(o: { profile: 7 | 8; width: number; height: number; fpsNum: number; fpsDen: number; el: boolean }): Uint8Array` — the 24-byte `dvcC` record: version 1.0, the profile, the level from the Dolby Vision level table (by pixel rate), `rpu_present_flag` 1, `el_present_flag` and `bl_present_flag` as given, `dv_bl_signal_compatibility_id` 6 for profile 7 and 1 for profile 8.
  - `copyVideo`'s `hdr` gains `'dv'`; the track gets `blockAdditionMappings: [{ idType: 0x64766343, extraData: dvcC }]`. A single-layer stream (RPU NALs inside the base layer, no EL) gets profile 8 and no merge.

- [ ] **Step 1: Failing tests:** `merges the enhancement layer into each unit` (disc-remux-hd `00000`: every packet carries one type-63 and one type-62 NAL after its base NALs; packet count is the plan's); `writes a dvcC for profile 7` (bytes for 1920×1080 24 fps); `finds the enhancement layer on a sub-path` (playlist `00001`); `refuses a missing enhancement unit` and `refuses an extra enhancement unit` (in-memory streams from `dolbyVisionEl` with `missing`/`extra`; the message names the time; `remuxPlan` writes nothing); `marks a single-layer stream profile 8`.
- [ ] **Step 2:** Run `npx vitest run --project encoder encoder/tests/remux/dolby-vision.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npx vitest run --project encoder encoder/tests/remux`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(encoder): remux keeps a Dolby Vision enhancement layer in the video track`.

### Task 6: TrueHD copy

**Files:**
- Modify: `encoder/src/remux/audio-copy.ts`, `encoder/src/remux/audio-layout.ts`, `encoder/src/remux/remux.ts` (`checkRemuxable` stops refusing 0x83), `encoder/src/remux/release.ts` (tokens)
- Test: `encoder/tests/remux/audio-copy.test.ts`, `encoder/tests/remux/audio-layout.test.ts`, `encoder/tests/remux/release.test.ts`

**Interfaces:**
- Consumes: the existing `segmentFrames`, `dropOverlaps`, `COPIED_AUDIO`, `AudioFramer('truehd')`.
- Produces:
  - `COPIED_AUDIO` gains `0x83 → { kind: 'truehd', codecId: 'A_TRUEHD' }`. The PID's AC-3 stream (PES `streamIdExtension` 0x76) is dropped before framing; TrueHD is 0x72.
  - Start: the first frame carrying a major sync whose start is at or after the planned start. End: the last frame that starts before the planned end. At a segment change, a frame of the earlier clip that overlaps the next clip's first frame is dropped, unless it carries a major sync, in which case the next clip's overlapping minor frame is dropped instead.
  - Blocks (designer's call): consecutive frames are grouped, a new block at every major sync and at most 24 frames (20 ms) per block, the block's timestamp the first frame's (the writer's whole-millisecond and summed-duration rules stay as they are).
  - `trueHdLayout(frame: Uint8Array): AudioLayout & { atmos: boolean }` — channels and LFE from the major sync's channel assignment (the 8-channel presentation when present, else the 6-channel one); `atmos` when the major sync announces a fourth substream with the 16-channel presentation. `readAudioLayout` uses it for 0x83.
  - Tokens: `TrueHD.5.1`, `TrueHD.7.1`, `TrueHD.Atmos.7.1` (Atmos with its bed's channels).

- [ ] **Step 1: Failing tests:** `copies TrueHD without its AC-3 stream` (disc3's 0x1102 stereo TrueHD: `A_TRUEHD`, no block contains an AC-3 sync word 0x0b77); `starts at the first major sync` (a planned start between major syncs: the first block holds a major sync and its timestamp is that frame's, ≥ 0); `joins two clips without dropping a major sync` (disc-remux-hd `00000`: track end within one TrueHD frame of the video's end, no major-sync frame missing, block timestamps increasing); `reads TrueHD 5.1 and Atmos from the major sync` (a 5.1 stream from `fixtures/synthetic/audio/truehd-51.thd`; a hand-edited major sync with the Atmos substream marks `atmos`); `names TrueHD.Atmos.7.1 and TrueHD.5.1`.
- [ ] **Step 2:** Run `npx vitest run --project encoder encoder/tests/remux`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(encoder): remux copies Dolby TrueHD, Atmos included`.

### Task 7: DTS-HD copy

**Files:**
- Modify: `encoder/src/remux/audio-copy.ts`, `encoder/src/remux/audio-layout.ts`, `encoder/src/remux/remux.ts` (`checkRemuxable` stops refusing 0x85 and 0x86), `encoder/src/remux/release.ts`, `docs/known-issues.md` (the plain-DTS XXCH line stays for core-only streams; DTS-HD streams now read their real layout)
- Test: as Task 6

**Interfaces:**
- Produces:
  - `COPIED_AUDIO` gains `0x85` and `0x86 → { kind: 'dtshd', codecId: 'A_DTS' }` (the framer already joins core and extension substream into one frame; every frame is a start point, as plain DTS).
  - `dtsHdLayout(frame: Uint8Array): AudioLayout & { kind: 'ma' | 'hra'; dtsx: boolean }` — channels and LFE from the extension substream's first asset descriptor (total channel count and speaker activity mask), `ma` when the asset carries an XLL extension, else `hra`; `dtsx` when the stream carries the DTS:X marker. The builder fixes the exact marker from ETSI TS 102 114 and checks it against a real DTS:X disc in Task 9; until then the fixture's `dtsx` option produces whatever marker the code detects, and the test names the marker in a comment.
  - Tokens: `DTS-HD.MA.5.1`, `DTS-HD.MA.7.1`, `DTS-HD.HRA.5.1`, `DTS-X.7.1`.
  - Across clips: the same placement by PTS as the other copied codecs (`dropOverlaps` at segment changes), checked on disc-remux-hd.

- [ ] **Step 1: Failing tests:** `copies DTS-HD MA with its extension` (disc-remux-hd 0x1101: `A_DTS`, every block begins with the core sync 0x7ffe8001 and contains the extension sync 0x64582025); `reads MA, HRA and DTS:X layouts` (frames from `dtsHdUnits`); `names DTS-HD.MA.5.1, DTS-HD.HRA.5.1 and DTS-X.7.1`; `joins two clips by PTS` (track end within one frame of the video's).
- [ ] **Step 2:** Run `npx vitest run --project encoder encoder/tests/remux`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the same. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(encoder): remux copies DTS-HD Master Audio, High Resolution and DTS:X`.

### Task 8: Video tokens, refusals, documentation

**Files:**
- Modify: `encoder/src/remux/release.ts` (`{video}`), `encoder/src/remux/remux.ts` (`checkRemuxable`: only MPEG-2 and VC-1 video, and no audio coding type the copy knows, are refused), `encoder/README.md` (Remuxes: what is copied now, the Dolby Vision layout, what is still refused), `encoder/src/remux/README.md`, `CHANGELOG.md`, `docs/known-issues.md`, `encoder/docs/superpowers/specs/2026-12-07-remux-design.md` (status line only if the owner has approved it)
- Test: `encoder/tests/remux/release.test.ts`, `encoder/tests/remux/remux.test.ts`, `encoder/tests/cli.test.ts`

**Interfaces:**
- Consumes: `copyVideo`'s `hdr` (Tasks 3 and 5).
- Produces: `ReleaseTokens.video` is `H.264`, `HEVC`, `HDR10.HEVC` or `DV.HDR10.HEVC`; `releaseTokens` takes the video's `hdr`. The release folder's tokens follow the same rule. The stage-1 tags for AC-3 and plain DTS change to the owner's style: `DD.2.0`, `DD.5.1`, `DTS.5.1` (were `DD2.0`, `DTS5.1`); E-AC-3 Atmos (a dependent substream carrying Atmos, read from its `addbsi`/JOC flag) is `DDP5.1.Atmos`. `FLAC2.0` and `DDP5.1` are unchanged.

- [ ] **Step 1: Failing tests:** `names HEVC, HDR10 and Dolby Vision` (unit); `writes audio tags in the owner's style` (unit: every tag in Global Constraints from a layout, including `DD.5.1`, `DTS.5.1` and `DDP5.1.Atmos`); `remuxes the HD disc into a release folder` (end to end on disc-remux-hd `00000` through `encodeEpisodes`, episodes `1-2`, release `Lantern.Road.S01`: file `Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD.5.1.DV.HDR10.HEVC-grp.mkv`; tracks `V_MPEGH/ISO/HEVC`, `A_TRUEHD`, `A_DTS`, `A_DTS`; the video track has the `dvcC` mapping and PQ colour; every track's first block at or after 0 ms and ends within one video frame plus one audio frame of each other); `still refuses MPEG-2 and VC-1` (exit 2 through the CLI on `fixtures/synthetic/disc-mpeg2`).
- [ ] **Step 2:** Run `npx vitest run --project encoder encoder/tests/remux encoder/tests/cli.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement and document. CHANGELOG: extend the `**Encoder remuxes:**` line with "HEVC video (HDR10 and Dolby Vision kept), Dolby TrueHD (Atmos included) and DTS-HD (Master Audio, High Resolution, DTS:X) copied as they are".
- [ ] **Step 4:** Run `npx vitest run --project encoder`, `npx vitest run tests/documentation.test.ts tests/public-api.test.ts tests/examples.test.ts`, `npm run typecheck`, `npm run licence-check`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(encoder): remux names HEVC, HDR10 and Dolby Vision releases`.

### Task 9: Check against real discs

- [ ] **Step 1:** With the owner's agreement, remux one episode each from a UHD disc with a Dolby Vision enhancement layer, a disc with TrueHD Atmos and a disc with DTS-HD MA (DTS:X if the library has one) from the owner's library (`nas:<key>`, ids only in anything said), into a scratch folder outside the repo. Read only; nothing on the NAS is written.
- [ ] **Step 2:** Check each with the local ffprobe: codecs and profiles, the Dolby Vision configuration ffprobe reports from `dvcC` (profile 7, BL+EL+RPU), HDR10 mastering values against the disc's SEI, TrueHD/DTS-HD channel layouts and the names the remux gave, frame counts against the plan, a decode of the start, a chapter boundary and the end (`ffmpeg -v error … -f null -`). For DTS:X, confirm the marker Task 7 reads. Where the owner has a MakeMKV file of the same episode, compare packet by packet as stage 1's check did.
- [ ] **Step 3:** Report the differences to the owner; delete the scratch output when they say so. Nothing is committed from this task; a found bug goes back to its task's code with a test built from made-up data.
