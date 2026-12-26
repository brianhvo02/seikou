# Seikō on Apple TV, deinterlacing: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An interlaced H.264 stream played at Original is deinterlaced in the Apple TV app by the site's own rules:
live footage to one picture a field, film back to its 24 pictures a second, each picture shown by the system's display
layer at its time, and the television asked for the rate the pictures really have.

**Architecture:** The app's decoder stand-in (`hardwareVideo` in `tvos/js/engine-parts.ts`) notices an interlaced stream
from its parameter set. Its units then go to the app to be decoded and *kept*, not shown, and the script feeds the
engine's own `Deinterlacer` one entry a frame, naming the picture by its time. The deinterlacer's backend is a set of
calls into the app: bind a kept picture to a slot, measure three slots on the GPU, draw rows or a field into a new pixel
buffer, show it at a time. Every rule (what a picture is made of, when it shows, when to step down, which rate to ask)
stays in TypeScript; Swift and Metal hold pictures, count and draw.

**Tech Stack:** TypeScript (strict) and Vitest; Swift, Metal (compute kernels for the measurements, render passes into
the planes of a pooled `CVPixelBuffer`), VideoToolbox, CoreVideo's Metal texture cache, on tvOS 17+; `xcodegen`, XCTest
and XCUITest in the tvOS simulator.

**Spec:** `docs/superpowers/specs/2026-12-26-apple-tv-deinterlacing-design.md`, as corrected against the code (its
header says where). Read it first, with its section 10; this plan argues from it. The site's rules:
`docs/superpowers/specs/2026-11-17-deinterlacing-design.md`. The app as it stands: `tvos/README.md`.

## Global Constraints

- No player rule is written in Swift or in a shader. What a picture is made from, when it shows, the cadence, the
  step-downs and the rate asked are decided by `packages/engine/src/deinterlace/` and `tvos/js/`. A rule the site has
  is imported from a package, never written a second time in `tvos/js`. The shaders compute what the site's shaders
  compute, and are checked against the engine's CPU references.
- Progressive and HDR streams keep today's path untouched: the same native calls with the same arguments in the same
  order, and a decoder session made exactly as today. Task 5 pins it.
- Packages never import React or `src/`. The engine's `Deinterlacer`, `CadenceDetector` and `PacingMonitor` are not
  changed; Task 1 moves one pure function out of the WebGL backend and changes nothing the site draws.
- New files start with `SPDX-License-Identifier: LGPL-3.0-or-later`. A file ported from FFmpeg-derived code keeps
  `LGPL-2.1-or-later` with its "Ported from" line and the upstream's copyright lines in its first 15 lines, and is
  recorded in a NOTICE (Task 9 says exactly where). Every export has a doc comment, and no comment names planning
  history (task, ruling or milestone numbers).
- The repo is public: made-up names only (Starfall Wanderer, Willow Gate Dawn) in code, tests, fixtures, pictures and
  commit messages. Test frames are made in code, never taken from a disc of the owner's.
- "Seikō" in text a person reads rendered (Markdown prose, on-screen text), "Seikou" in identifiers, comments, paths,
  licence headers, `NOTICE` files and logs.
- Nothing is installed on a television, and `devicectl` is never run. One simulator:
  "Apple TV 4K (4th generation) (at 1080p)".
- `sim-e2e.ts` shares its ports with the NAS E2E: one run of either at a time, across checkouts. It removes the app and
  its pairing from that simulator.
- Commit by file name. Never `git add -A`, never `git stash`, never push. End each message with the two attribution
  lines the session gives.
- A user-facing change adds its line under `## Unreleased` in `CHANGELOG.md` in the same commit. Here that is Task 10,
  the commit that turns the feature on.
- After a change under `packages/*/src`: `npm run devsite:model`.
- Values: the ring has 10 slots; the script holds 6 units back for display order (`REORDER`, the app's own `reorder`);
  an interlaced stream is decoded `REORDER + LOOKAHEAD + 1` = 12 pictures further ahead; a bind waits 2 s for its
  picture; a rate is asked after 30 evenly spaced pictures, another only after 10 s of it; steps between pictures'
  times count as equal within 500 µs.

## Commands

The steps name these by the word in bold.

- **types**: `npx tsc -b`; no output.
- **tv**: `npx vitest run --project tvos`; every test passes. For one file: `npx vitest run <file>`.
- **engine**: `npm run devsite:model`, then `npx vitest run packages/engine/src/deinterlace tests/documentation.test.ts tests/public-api.test.ts tests/examples.test.ts`; every test passes.
- **page** `<specs>`: stop a stale preview on :4173, `npm run build`, then `npx playwright test <specs> --project=chromium`;
  every test passes.
- **licence**: `npm run licence-check`; `licence-check: ok (… derived files checked against the NOTICEs)`.
- **xcode**: `sh tvos/build-js.sh && (cd tvos/app && xcodegen generate)`, needed after Swift, Metal or fixture files are added.
- **swift** `[<class>]`: `xcodebuild test -project tvos/app/Seikou.xcodeproj -scheme Seikou -sdk appletvsimulator -destination 'platform=tvOS Simulator,name=Apple TV 4K (4th generation) (at 1080p)' -derivedDataPath tvos/app/build/dd -parallel-testing-enabled NO [-only-testing:SeikouTests/<class>]`; `** TEST SUCCEEDED **`.
  A variable a test reads is given as `TEST_RUNNER_<NAME>=…` in front (the test sees `<NAME>`).
- **units**: `npx tsx tvos/tools/interlaced-units.ts 00000 /tmp/interlaced-units.bin` (Task 2 writes the tool); the
  tests that decode real units read `INTERLACED_UNITS` and skip without it.

## What the code says (the plan rests on these)

1. **Field flags and "interlaced".** The engine's decoder wrapper hands the stand-in only `{ type, timestamp, data }`
   (`packages/engine/src/decode/video-decoder.ts:349`), and reads `pic_struct` itself only when `onFieldInput` is set
   (`:344-347`), which on the television it never is: with no WebGL the session gets no deinterlacer
   (`packages/engine/src/player.ts:1939-1941`, `:5017-5024`). But `data` is the whole access unit in Annex B, parameter
   sets and SEI included (`makeChunk` returns its init, `tvos/js/engine-parts.ts:243`, read back at `:215`). So the
   stand-in reads it with `@seikou/bdmv/codecs/h264`: `analyzeAvc(data).sps` (`h264.ts:332`), `avcIsInterlaced(sps)`
   (`:56`), `avcTiming(sps)` (`:189`), `avcPicStruct(data, timing)` (`:259`), then `flagsFromPicStruct`
   (`packages/engine/src/deinterlace/field-input.ts:66`). A unit is one PES; whether a field-coded (PAFF) frame's two
   fields always lie in one is not shown by the code, and the fixture is MBAFF (x264, `scripts/make-interlaced-disc.ts:58`).
   See "Not settled by reading".
2. **Display order.** Units arrive in decode order. The app's decoder restores display order by holding 6 pictures
   (`tvos/app/Sources/Player/Decoder.swift:20`, `:50-52`). The script does the same with entries: a list sorted by
   time, the earliest leaving once it holds more than `REORDER` = 6. The engine already hears of pictures late
   (`HELD_PICTURES` = 12, `engine-parts.ts:184`, `:222-223`) and decodes `maxQueuedFrames` = 8 more ahead
   (`packages/engine/src/memory-profile.ts:110`); an interlaced stream needs 6 + `LOOKAHEAD` 5 + 1 of that
   (`packages/engine/src/deinterlace/cadence.ts:76`, `deinterlacer.ts:504`), so the stand-in holds 12 more for it.
3. **`Deinterlacer.render` from `onPictures`.** Pictures are made, each taking a reference on its slots
   (`deinterlacer.ts:552`), before the frames let go of theirs (`:505-507`) and before `onPictures` runs (`:508`); so
   `render(picture)` may be called at once. It returns whatever the backend's `render` returns, typed `OffscreenCanvas`
   (`:411-424`), and throws for a closed picture only when nothing was drawn before. `close()` gives the slots back
   (`:553-556`), and a later `push` reuses a slot with `upload` (`:314-317`): the app does its calls in order on one
   queue, so a draw is done before the slot is bound again. `push` hands `input.planes` to `upload` untouched (`:317`),
   so the planes can be an object with one more field, the picture's time. **No engine class or type changes.**
4. **Metal.** The session is made with only an IOSurface asked for (`Decoder.swift:27`), so VideoToolbox picks the
   format. A kept stream's session asks for `kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange` and
   `kCVPixelBufferMetalCompatibilityKey`. Planes are read through `CVMetalTextureCache` as `.r8Unorm` and `.rg8Unorm`
   and turned to whole numbers in the shader (`uint(v * 255.0 + 0.5)`, exact for 8 bits). Drawing renders into the two
   planes of a buffer from a `CVPixelBufferPool` of the same format. The measurements are the site's three passes
   (`packages/engine/src/deinterlace/gl-backend.ts:37-183`) as compute kernels writing into `MTLBuffer`s; the last
   writes ten words into a shared buffer, read in the command buffer's completed handler, never by waiting. The words
   are the layout `metricsFromCounts` takes (`gl-backend.ts:767-797`).
5. **The simulator.** Not known: whether its VideoToolbox decodes interlaced H.264, in which format, and whether the
   texture cache and render targets on pixel-buffer planes work there. Task 2 finds out before any Swift is built on it.
6. **References.** `frameMetrics` (`packages/engine/src/deinterlace/metrics-cpu.ts:124`), `bwdifField` and
   `bwdifIntraField` (`bwdif-cpu.ts:212`, `:222`). The Swift test bundle takes resources by explicit path
   (`tvos/app/project.yml:119-130`).
7. **Pacing.** The site judges each display tick with `PacingMonitor` and passes the verdict on
   (`packages/engine/src/deinterlace/interlaced-video.ts:212-218`); `returnToFieldRate` follows the viewer's `seek`
   and chapter skip only (`player.ts:1369-1371`, `:5743-5745`). The app's script has a frame a display tick
   (`tvos/js/engine-host.ts:211`), and every command passes through `give` (`:313-319`).
8. **Calling back.** The app never calls into the script from another thread. Answers wait in the app until the
   script takes them (`netTake`, `tvos/app/Sources/Player/Net.swift:74-79`), in `frame` and `idle`
   (`engine-host.ts:213`, `:233`), and the app wakes the script's thread when one is ready
   (`tvos/app/Sources/ScriptHost.swift:303`). Measurements come back the same way.
9. **The rate.** `askRate` counts the times of units as they are submitted (`tvos/app/Sources/Player/Video.swift:211`,
   `:42-60`), which for a kept stream says the frame rate, not the pictures'. The script asks instead (`vtRate`).
10. **The licence check** reads the headers of `*.ts`, `*.tsx` and `*.c` only (`scripts/licence-check.sh:48`) and the
    NOTICEs of seven packages (`:65-67`), whose derived paths must end `.ts` or be `native/….c` (`:58`). Nothing under
    `tvos/` is a package, and there is no NOTICE there.

### Not settled by reading

- What the simulator's decoder does (Task 2).
- Field-coded (PAFF) discs: untested by any fixture. The stand-in gives the app the unit as it gets it, as today.
- How many steps of the cadence detector's first frames come out as video before film locks (it decides the wait
  before the first rate is asked, not whether it is right).

## Findings

Task 2 fills this in and commits it. Later tasks read it. Found by `DeinterlaceProbeTests` in the simulator
"Apple TV 4K (4th generation) (at 1080p)", tvOS 27.2, Xcode 27.3, with 48 units of playlist 00000. No way round is needed.

| | Question | Found | Then |
|---|---|---|---|
| F1 | Does the simulator's VideoToolbox decode the fixture's 1080i units? | Yes: 48 pictures of 48 units, 1920x1080, none failed; the one looked at holds both fields, woven. `kCVImageBufferFieldCountKey` says 1, and there is no field detail, so the attachment does not tell an interlaced picture here. | no: Task 11's check is skipped with a line saying so, and the documents leave the end-to-end proof to the television |
| F2 | Which pixel format, with and without asking for `420v`? | `420v` both times, asked for or not. The planes of a decoded picture are seen as textures too, also of the session that asked only for an IOSurface. | not `420v` even when asked: the app reports a failure for the stream and it plays as today |
| F3 | Do `.r8Unorm` and `.rg8Unorm` textures of a `420v` buffer's planes read right through the texture cache? | Yes: 0 of 14688 bytes wrong (made picture, 136x72, read by a compute kernel). | no: in the simulator only (`#if targetEnvironment(simulator)`), slots copy the planes into textures through a shared `MTLBuffer` and a blit; the documents say the television's path is then not tested |
| F4 | Can those plane textures be render targets, the result read by locking the buffer? | Yes: 0 of 14688 bytes wrong (render passes into both planes, read by locking the buffer). | no: in the simulator only, draw into private textures and copy to the buffer through a blit to a shared `MTLBuffer` |
| F5 | Does a compute kernel's write to a shared `MTLBuffer` read back in the completed handler? | Yes: ten words counted with atomics by a kernel, right in the completed handler. | no: stop and say so; nothing here works without it |

## Review Focus

Most likely first. Each is pinned by a test in the task named.

1. **A film that is not interlaced plays differently than before.** A progressive or HEVC stream must cause no new
   native call and no changed one. (Task 5: the calls recorded for `disc1` and `disc-hevc-sdr` equal those recorded
   before the change.)
2. **A picture missing, doubled or out of order:** B pictures arrive before the pictures shown before them; the ring
   is full; the stream ends or a still is held with frames still waiting. Every frame becomes pictures once, in time
   order, and the last frames of a stream come out. (Task 4: order, parked, flush. Task 5: a still.)
3. **A seek, a stop or leaving the app with pictures on their way:** an old picture shown after the seek, a bind
   waiting for a picture that will never come, a measurement answered into the next stream. (Tasks 4, 7, 10.)
4. **The deinterlacer stops and the screen stays on its last picture.** Any failure (no picture within 2 s, a draw
   that fails, a format that is not `420v`) turns the stream to today's path from the next unit, once, and says so in
   the log. (Tasks 5, 10.)
5. **The television changing mode back and forth,** or being asked for the frame rate when the pictures have the
   field rate. (Task 4: the rate rule. Task 10: the app asks only when told.)

## File map

```
packages/engine/src/deinterlace/draw-plan.ts    which rows and frames a picture is drawn from       (Task 1)
tvos/js/unit-harness.ts                          the units a disc's playlist gives the decoder      (Task 2)
tvos/tools/interlaced-units.ts                   writes them to a file for the Swift tests          (Task 2)
tvos/tools/make-deinterlace-fixture.ts           made frames, expected counts and pictures          (Task 2)
tvos/js/engine-parts.ts                          DeinterlaceNatives; the stand-in's switch          (Tasks 3, 5)
tvos/js/fake-natives.ts                          the app's deinterlacer, in memory                  (Task 3)
tvos/js/deinterlace.ts                           the backend over the natives; the feed; pacing     (Tasks 4, 6)
tvos/js/engine-host.ts                           pump, tick, the viewer's seek                      (Tasks 5, 6)
tvos/app/Sources/Player/KeptPictures.swift       decoded pictures by time                           (Task 7)
tvos/app/Sources/Player/Decoder.swift, Video.swift   where a picture goes; keep                     (Tasks 7, 10)
tvos/app/Sources/Player/Deinterlace.swift        slots, the queue, measure, draw, show              (Tasks 8-10)
tvos/app/Sources/Player/Deinterlace.metal        measuring kernels, the rows pass (LGPL-3.0)        (Tasks 8, 9)
tvos/app/Sources/Player/DeinterlaceBwdif.metal   the field pass (LGPL-2.1, from FFmpeg's bwdif)     (Task 9)
tvos/NOTICE, scripts/licence-check.sh            the record of the derived shader                   (Task 9)
tvos/app/Sources/Player/PlayerNatives.swift      the natives                                        (Tasks 3, 10)
```

---

## Part A: the engine's rule, and what to measure against

### Task 1: which rows and frames a picture is drawn from

The WebGL backend decides inside `render` and `bwdif` (`gl-backend.ts:480-496`, `:530-535`) which frame gives the even
rows of a match, when a field has no previous frame, and what stands in for a missing neighbour. The app needs the
same decisions. They move into a pure function both call.

**Files:** Create `packages/engine/src/deinterlace/draw-plan.ts`, `draw-plan.test.ts`. Modify
`packages/engine/src/deinterlace/gl-backend.ts`.

**Interfaces — produces** (`@internal`, imported as `@seikou/engine/deinterlace/draw-plan`):

```ts
/** What a picture is drawn from, in slots. */
export type DrawPlan =
  /** Rows 0, 2, … from `even` and rows 1, 3, … from `odd`: a weave (the same slot twice) or a field match. */
  | { readonly kind: 'rows'; readonly even: number; readonly odd: number }
  /**
   * One field of `cur` kept (`parity` 0 the top field's rows, 1 the bottom's) and the other rows interpolated, with
   * `prev` and `next` (each `cur` where the stream has none). `dspParity` is `parity` xor top field first; `intra`
   * is a stream's first field, which is interpolated from its own frame alone.
   */
  | { readonly kind: 'field'; readonly prev: number; readonly cur: number; readonly next: number; readonly parity: 0 | 1; readonly dspParity: 0 | 1; readonly intra: boolean };

/** The plan for `op` on the frame in `slots.cur`; `fieldOrder` as `DeinterlaceBackend.render` takes it. */
export function drawPlan(op: PictureOp, slots: { readonly prev: number | null; readonly cur: number; readonly next: number | null }, fieldOrder: 'tff' | 'bff'): DrawPlan;
```

- [ ] **Step 1: Failing tests**, with `slots = { prev: 1, cur: 2, next: 3 }` unless said:

```ts
expect(drawPlan({ kind: 'weave' }, slots, 'tff')).toEqual({ kind: 'rows', even: 2, odd: 2 });
expect(drawPlan({ kind: 'match', with: 'prev' }, slots, 'tff')).toEqual({ kind: 'rows', even: 2, odd: 1 });
expect(drawPlan({ kind: 'match', with: 'prev' }, slots, 'bff')).toEqual({ kind: 'rows', even: 1, odd: 2 });
expect(drawPlan({ kind: 'match', with: 'next' }, slots, 'tff')).toEqual({ kind: 'rows', even: 3, odd: 2 });
expect(drawPlan({ kind: 'match', with: 'next' }, slots, 'bff')).toEqual({ kind: 'rows', even: 2, odd: 3 });
// a match whose other frame is gone is the frame as coded
expect(drawPlan({ kind: 'match', with: 'prev' }, { prev: null, cur: 2, next: 3 }, 'tff')).toEqual({ kind: 'rows', even: 2, odd: 2 });
expect(drawPlan({ kind: 'interpolate', field: 'top' }, slots, 'tff')).toEqual({ kind: 'field', prev: 1, cur: 2, next: 3, parity: 0, dspParity: 1, intra: false });
expect(drawPlan({ kind: 'interpolate', field: 'bottom' }, slots, 'tff')).toEqual({ kind: 'field', prev: 1, cur: 2, next: 3, parity: 1, dspParity: 0, intra: false });
// a stream's first field: top for top field first, bottom for bottom field first
expect(drawPlan({ kind: 'interpolate', field: 'top' }, { prev: null, cur: 2, next: 3 }, 'tff')).toMatchObject({ prev: 2, intra: true });
expect(drawPlan({ kind: 'interpolate', field: 'bottom' }, { prev: null, cur: 2, next: 3 }, 'tff')).toMatchObject({ prev: 2, intra: false });
expect(drawPlan({ kind: 'interpolate', field: 'bottom' }, { prev: null, cur: 2, next: 3 }, 'bff')).toMatchObject({ prev: 2, parity: 1, dspParity: 1, intra: true });
expect(drawPlan({ kind: 'interpolate', field: 'top' }, { prev: 1, cur: 2, next: null }, 'tff')).toMatchObject({ next: 2 });
```

- [ ] **Step 2:** `npx vitest run packages/engine/src/deinterlace/draw-plan.test.ts`. Expected: FAIL, no module.
- [ ] **Step 3:** Write it. `GlDeinterlaceBackend.render` keeps its own check that a neighbour has the frame's pixel format (`same`), passes the slots that pass it to `drawPlan`, and draws the plan; `bwdif` takes the plan's `parity`, `dspParity`, `intra`, `prev` and `next` in place of working them out. No shader and no uniform changes.
- [ ] **Step 4:** **engine**, **types**, **page** `tests/e2e/deinterlace.spec.ts`. Expected: pass; the site's pictures are compared with ffmpeg's there.
- [ ] **Step 5:** Commit `refactor(engine): which rows and frames a deinterlaced picture is drawn from, as a function`.

### Task 2: what the simulator does, and frames to measure against

Two things later tasks cannot be written without: what the simulator's decoder and Metal really do, and made frames
with the numbers and pictures the engine's CPU code gives for them.

**Files:** Create `tvos/js/unit-harness.ts`, `tvos/tools/interlaced-units.ts`, `tvos/tools/make-deinterlace-fixture.ts`,
`tvos/js/deinterlace-fixture.test.ts`, `tvos/app/Tests/DeinterlaceProbeTests.swift`,
`tvos/app/Tests/deinterlace-fixture.json`, `tvos/app/Tests/deinterlace-fixture.bin` (both written by the tool). Modify
`tvos/app/project.yml`, `package.json` (script `tvos:deinterlace-fixture`), this plan's Findings.

**Interfaces — consumes** `drawPlan` (Task 1). **Produces:**

```ts
// tvos/js/unit-harness.ts
/** One access unit as the app's decoder is given it. */
export interface RecordedUnit { readonly data: Uint8Array; readonly us: number; readonly key: boolean; readonly hevc: boolean }
/**
 * The first `count` units the engine gives the decoder for playlist `playlistId` of `fixtures/synthetic/<disc>`,
 * played from its start through the real engine on natives in memory, in the order given.
 */
export function recordedUnits(disc: string, playlistId: string, count: number): Promise<RecordedUnit[]>;
```

It is `engine-host.test.ts`'s `setUp` and `run` (a `fakeNas`, `fakeNatives`, `createNativeEngine`, `makeController`,
`openRemote` at `{ playlistId, timeUs: 0, hdmv: null, playback: null }`) with `natives.vtDecode` replaced by a recorder
that copies the bytes; after Task 5 it records `vtKeep` as well, in the one list.

`tvos/tools/interlaced-units.ts <playlist> <file>` writes `recordedUnits('disc-interlaced', playlist, 48)` to a file
that is never committed: for each unit a 4-byte length (big-endian), the time as a 64-bit float (big-endian,
microseconds), one byte 1 for a key unit, then the bytes.

`tvos/tools/make-deinterlace-fixture.ts [--check]` (`npm run tvos:deinterlace-fixture`) writes the two fixture files,
or with `--check` fails when they differ from what it would write:

- Frames are 136 x 72 (three comb cells across and two down, the last of each a part cell), NV12, rows packed. Five
  frames woven from ten moments, top field first: frame `k` has its even rows from moment `2k` and its odd rows from
  moment `2k + 1`. A moment is a background (`40 + ((3 * x + 5 * y) & 127)` plus noise of ±3 from a fixed linear
  congruential generator) with a 24 x 40 box of 220 that moves 6 pixels a moment; U is 128, 160 inside the box; V is
  `96 + (x >> 1)`. Chroma row `j` is taken from the moment of its parity, as an interlaced 4:2:0 frame stores it.
- `deinterlace-fixture.bin`: the five frames, then the pictures, each `136 * 72 * 3 / 2` bytes.
- `deinterlace-fixture.json`:

```ts
interface Fixture {
  readonly width: 136; readonly height: 72; readonly frames: 5;
  /** Slots are frame numbers. `counts` in the order `metricsFromCounts` reads them. */
  readonly measures: readonly { readonly prev: number; readonly cur: number; readonly next: number; readonly counts: readonly number[] }[];
  /** `offset` in bytes into the .bin. */
  readonly pictures: readonly { readonly name: string; readonly plan: DrawPlan; readonly cheap: boolean; readonly offset: number }[];
}
```

- Measures: `(0, 0, 1)`, `(0, 1, 2)`, `(1, 2, 3)`, `(3, 4, 4)` (a missing neighbour is the frame itself, as the script
  passes it). The ten counts come from `frameMetrics` alone, on the luma: with `WIN = 4 * COMB_CELL * COMB_CELL`,
  `px = width * height`, `t = frameMetrics(P, C, N, 'tff')`, `b = frameMetrics(P, C, N, 'bff')` and
  `tp = frameMetrics(P, C, null, 'tff')`: woven `t.combWoven * WIN`; topPrev `t.combMatchPrev * WIN`; bottomPrev
  `b.combMatchPrev * WIN`; topNext `b.combMatchNext * WIN`; bottomNext `t.combMatchNext * WIN`; totalTopPrev
  `tp.motionTff * px`; totalBottomPrev `tp.motionBff * px`; totalTopNext `(t.motionBff - tp.motionBff) * px`;
  totalBottomNext `(t.motionTff - tp.motionTff) * px`; diff `t.diffPrev * px * 255`; each rounded.
- Pictures, each the plan `drawPlan` gives and the bytes that plan means: for `rows`, luma and chroma rows by parity
  from the two frames; for `field`, `bwdifIntraField(cur, parity)` when `intra`, else
  `bwdifField(prev, cur, next, parity, (parity ^ dspParity) === 1)`, on Y, U and V apart, and with `cheap` each
  interpolated row the average of the kept rows above and below, rounded down, the one neighbour twice at an edge
  (`gl-shaders.ts:133`). Named: `weave`, `match-prev-tff`, `match-next-tff`, `match-prev-bff`, `match-next-bff` (all on
  frame 2), `top-first` and `bottom-first` (frame 0, no previous), `top-mid` and `bottom-mid` (frame 2),
  `bottom-mid-bff`, `bottom-last` (frame 4, no next), `top-mid-cheap`, `bottom-mid-cheap`.

```swift
// tvos/app/Tests/DeinterlaceProbeTests.swift: prints one line a finding, `finding F3: yes (…)`, and fails only without a Metal device
final class DeinterlaceProbeTests: XCTestCase {
    func testTheDecoderOnInterlacedUnits() throws      // F1, F2; skips without INTERLACED_UNITS
    func testPlaneTexturesOfAPixelBuffer() throws      // F3, F4
    func testAKernelsBufferIsReadWhenTheWorkIsDone() throws   // F5
}
```

The decoder probe has its own few lines turning a unit's Annex B into a length-prefixed sample (the app's are inside
`VideoOut.decode` until Task 7); it decodes all 48 units twice, with only an IOSurface asked for and with `420v` and
Metal compatibility asked for, and prints how many pictures came, their format's four characters, their size and
their `kCVImageBufferFieldCountKey`.

- [ ] **Step 1: Failing test** `tvos/js/deinterlace-fixture.test.ts`:

```ts
it('is what the tool writes now', () => expect(spawnSync('npx', ['tsx', 'tvos/tools/make-deinterlace-fixture.ts', '--check']).status).toBe(0));
it('counts what the engine measures', () => {
  // for every measure, both orders, with a neighbour missing where prev or next is cur
  expect(metricsFromCounts(Uint32Array.from(m.counts), { prev: m.prev !== m.cur, next: m.next !== m.cur, fieldOrder }, 136 * 72))
    .toEqual(frameMetrics(m.prev !== m.cur ? luma(m.prev) : null, luma(m.cur), m.next !== m.cur ? luma(m.next) : null, fieldOrder));
});
it('holds frames that comb', () => {
  const [woven, topPrev, bottomPrev] = fixture.measures[2]!.counts;
  expect(woven).toBeGreaterThan(100);
  expect(topPrev).not.toBe(bottomPrev);
});
it('records the units a playlist gives the decoder', async () => {
  const units = await recordedUnits('disc-interlaced', '00000', 8);
  expect(units.map((u) => u.key)).toEqual([true, false, false, false, false, false, false, false]);
  expect(avcIsInterlaced(analyzeAvc(units[0]!.data).sps!)).toBe(true);
  expect(units.every((u) => !u.hevc)).toBe(true);
});
```

  (`toEqual` on the metrics is exact: every value is a count over a whole number. If a rounding differs in the last
  place, the tool's derivation is wrong, not the test.)
- [ ] **Step 2:** `npx vitest run tvos/js/deinterlace-fixture.test.ts`. Expected: FAIL, no tool.
- [ ] **Step 3:** Write the harness, the two tools and the fixture; add to `project.yml`'s `SeikouTests` the two files as resources, and `"*.bin"` to the excludes of `Tests`.
- [ ] **Step 4:** **types**, **tv**. Expected: pass.
- [ ] **Step 5:** Write the probe. **units**, **xcode**, then `TEST_RUNNER_INTERLACED_UNITS=/tmp/interlaced-units.bin` **swift** `DeinterlaceProbeTests`. Copy each `finding` line into this plan's Findings table, with the simulator's tvOS version. If F5 is no, stop and report.
- [ ] **Step 6:** Commit `test(tvos): frames to check the deinterlacer against, and what the simulator's decoder and Metal do`.

---

## Part B: the script

### Task 3: the natives' contract, the app in memory, and stubs that say no

**Files:** Modify `tvos/js/engine-parts.ts`, `tvos/js/engine-host.ts`, `tvos/js/fake-natives.ts`,
`tvos/js/engine-parts.test.ts`, `tvos/app/Sources/Player/PlayerNatives.swift`. Create
`tvos/app/Tests/NativesTests.swift`.

**Interfaces — produces**, in `engine-parts.ts` (`PlayerNatives` in `engine-host.ts` extends `DeinterlaceNatives`):

```ts
/** A measurement's answer: its id, the ten counts in the order `metricsFromCounts` reads them (null when it failed), and the luma's pixels. */
export type MeasureAnswer = readonly [id: number, counts: Uint32Array | null, pixels: number];
/**
 * What the app's deinterlacer has to tell since the last call: the measurements answered, why it stopped ('' while it
 * works), the pictures it sent to the layer, and how late the latest of them was in microseconds (0 when on time).
 */
export type DeinterlaceNews = readonly [answers: readonly MeasureAnswer[], failure: string, shown: number, lateUs: number];

/**
 * The app's side of deinterlacing. Pictures are named by their time in microseconds, slots by number from 0. But for
 * `vtCanDeinterlace`, `vtKeep` and `vtDeinterlaceTake`, a call is queued and done in order on the app's own thread;
 * none waits.
 */
export interface DeinterlaceNatives {
  /** Whether the app can deinterlace: a Metal device, and its shaders built. */
  vtCanDeinterlace(): boolean;
  /** Takes one H.264 access unit, as `vtDecode` does, whose picture is kept under its time and not shown. */
  vtKeep(data: Uint8Array, us: number, key: boolean): void;
  /** Puts the kept picture of `us` into `slot`, in place of what it held. Waits in the app, up to 2 s, for the decoder. */
  vtBind(slot: number, us: number): void;
  /** The kept picture of `us` is not wanted. */
  vtForget(us: number): void;
  /** Measures the luma of slot `cur` against `prev` and `next`; answered under `id`. */
  vtMeasure(id: number, prev: number, cur: number, next: number): void;
  /** Draws a picture: rows 0, 2, … of each plane from slot `even`, rows 1, 3, … from `odd`. */
  vtDrawRows(even: number, odd: number): void;
  /** Draws a picture of one field of `cur`, as `DrawPlan`'s `field` says; with `cheap` the other rows are line averages. */
  vtDrawField(prev: number, cur: number, next: number, parity: number, dspParity: number, intra: boolean, cheap: boolean): void;
  /** Sends the picture drawn last to the screen for `us`, lasting `durationUs`. */
  vtShow(us: number, durationUs: number): void;
  /** Asks the television for `fps` pictures a second. */
  vtRate(fps: number): void;
  /** Drops every kept picture, every slot and every call still queued. */
  vtDeinterlaceReset(): void;
  vtDeinterlaceTake(): DeinterlaceNews;
}
```

In `fake-natives.ts`, `FakeNatives` gains `deinterlace: FakeDeinterlace`, and two helpers:

```ts
export interface FakeDeinterlace {
  /** What `vtCanDeinterlace` answers; true to begin with. */
  can: boolean;
  /** Every deinterlacing call but `vtCanDeinterlace` and `vtDeinterlaceTake`, as `name arg arg …`, oldest first. */
  readonly calls: string[];
  /** The times of the units given to `vtDecode`, and to `vtKeep`, oldest first. */
  readonly decoded: number[];
  readonly kept: number[];
  /** The time bound to each slot. */
  readonly slots: Map<number, number>;
  /** How many pictures were bound before the one in `slot`: its place in the stream since the last reset. */
  indexOf(slot: number): number;
  /** The counts a measurement is answered with; a clean, still frame by default. Null fails it. */
  counts: (prev: number, cur: number, next: number) => Uint32Array | null;
  /** While false, measurements wait unanswered. */
  answering: boolean;
  /** Reported at the next take, once. */
  failure: string;
  /** How late each picture shown from now on is. */
  lateUs: number;
  /** The pictures shown: the draw call that made each, its time and duration. */
  readonly shown: { readonly drawn: string; readonly us: number; readonly durationUs: number }[];
  /** The rates asked. */
  readonly rates: number[];
}
/** Counts that `metricsFromCounts` turns back into `m` for a top-field-first stream of `pixels` pixels. */
export function countsFor(m: FrameMetrics, pixels: number): Uint32Array;
/** The pixels the fake says a luma plane has. */
export const FAKE_PIXELS = 1920 * 1080;
```

The fake keeps unbound pictures by time: `vtBind` of a time never given to `vtKeep`, or forgotten, sets `failure` to
`no picture for <us>`. `vtShow` with nothing drawn since the last show sets it to `nothing drawn`.
`vtDeinterlaceReset` empties slots, kept pictures and waiting answers, and not `calls`.

Swift, replaced in Task 10: `vtCanDeinterlace` answers false, `vtDeinterlaceTake` answers `[[], "", 0, 0]`, the rest
do nothing.

- [ ] **Step 1: Failing tests** in `engine-parts.test.ts`:

```ts
it('turns counts back into the metrics they came from', () => {
  for (const m of simMetrics([...telecine(0, 10), ...videoFrames(10, 5)])) {
    const back = metricsFromCounts(countsFor(m, FAKE_PIXELS), { prev: true, next: true, fieldOrder: 'tff' }, FAKE_PIXELS);
    for (const k of Object.keys(m) as (keyof FrameMetrics)[]) expect(back[k]).toBeCloseTo(m[k], 4);
  }
});
it('the app in memory binds, measures and shows as it is told', () => {
  const { natives: n, deinterlace: d } = fakeNatives(fetch);
  n.vtKeep(new Uint8Array(1), 100, true);
  n.vtBind(0, 100);
  n.vtMeasure(7, 0, 0, 0);
  n.vtDrawRows(0, 0);
  n.vtShow(100, 33_367);
  expect(n.vtDeinterlaceTake()).toEqual([[[7, d.counts(0, 0, 0), FAKE_PIXELS]], '', 1, 0]);
  expect(n.vtDeinterlaceTake()).toEqual([[], '', 0, 0]);
  expect(d.shown).toEqual([{ drawn: 'vtDrawRows 0 0', us: 100, durationUs: 33_367 }]);
  n.vtBind(1, 200);
  expect(n.vtDeinterlaceTake()[1]).toBe('no picture for 200');
});
```

  and in `NativesTests.swift`: a `JSContext` with `installPlayerNatives` has a function under every name of
  `DeinterlaceNatives` (the eleven names written out in the test), `vtCanDeinterlace()` is false, and
  `vtDeinterlaceTake()` is an array of four.
- [ ] **Step 2:** `npx vitest run tvos/js/engine-parts.test.ts`. Expected: FAIL, not exported.
- [ ] **Step 3:** Implement. **Step 4:** **types**, **tv**, **xcode**, **swift** `NativesTests`. Expected: pass.
- [ ] **Step 5:** Commit `feat(tvos): what the script asks of the app to deinterlace, with the app saying it cannot yet`.

### Task 4: the backend over the natives, and the feed

**Files:** Create `tvos/js/deinterlace.ts`, `tvos/js/deinterlace.test.ts`.

**Interfaces — consumes** `DeinterlaceNatives`, `MeasureAnswer`, the fakes (Task 3), `drawPlan` (Task 1); from the
engine `Deinterlacer`, `DeinterlaceBackend`, `DeinterlaceStats`, `LOOKAHEAD`, `metricsFromCounts`
(`@seikou/engine/deinterlace/gl-backend`), `FieldFlags`, `YuvPlanes`, `PlaneMatrix`. **Produces:**

```ts
/** Units held back so that a later one with an earlier time can still pass them: what the app's decoder holds. */
export const REORDER = 6;
/** Slots in the ring. */
export const DEINTERLACE_RING = 10;
/** Pictures an interlaced stream is decoded further ahead: those the feed and the cadence detector hold back. */
export const DEINTERLACE_DELAY = REORDER + LOOKAHEAD + 1;
/** Evenly spaced pictures in a row before the television is asked for their rate. */
export const RATE_PICTURES = 30;
/** How long another rate must last before the television is asked for it, in microseconds. */
export const RATE_HOLD_US = 10_000_000;

/** A picture the app keeps, as the deinterlacer's planes: no bytes, and the time the app knows it by. */
export interface KeptPlanes extends YuvPlanes { readonly us: number }
export function keptPlanes(us: number, matrix: PlaneMatrix): KeptPlanes;

/** The deinterlacer's backend over the app. */
export interface NativeBackend extends DeinterlaceBackend {
  /** Settles the measurements the app has answered; one that failed rejects. */
  settle(answers: readonly MeasureAnswer[]): void;
  /** Rejects every measurement still out: the app has dropped them. */
  abandon(reason: string): void;
}
export function nativeBackend(native: Pick<DeinterlaceNatives, 'vtBind' | 'vtMeasure' | 'vtDrawRows' | 'vtDrawField'>): NativeBackend;

/** What an `InterlacedFeed` is built with. */
export interface FeedDeps {
  readonly native: DeinterlaceNatives;
  /** The stream's frame duration in microseconds. */
  readonly frameDurationUs: number;
  readonly nowMs: () => number;
  readonly log: (line: string) => void;
  /** `nativeBackend(native)` unless a test measures for itself. */
  readonly backend?: NativeBackend;
}

/** One interlaced stream's way from units to pictures on the screen. */
export class InterlacedFeed {
  constructor(deps: FeedDeps);
  /** A unit that was given to `vtKeep`, in decode order. */
  add(us: number, flags: FieldFlags, matrix: PlaneMatrix): void;
  /** The stream ends here: every unit added becomes pictures. Settles once they are shown, or it has failed or been reset. Units added after it start a new stream. */
  flush(): Promise<void>;
  /** A seek: nothing added so far is shown. */
  reset(): void;
  /** Takes what the app has to tell, and pushes what waited for a slot. Each frame and between frames. */
  pump(): void;
  /** Why it stopped, or null while it works. Once set, `add` does nothing. */
  readonly failure: string | null;
  readonly stats: DeinterlaceStats;
}
```

Decisions:
- `nativeBackend.upload(slot, planes)` is `vtBind(slot, (planes as KeptPlanes).us)`. `measure(prev, cur, next, order)` sends `vtMeasure(id, prev ?? cur, cur, next ?? cur)` with ids counting from 1, and resolves with `metricsFromCounts(counts, { prev: prev !== null, next: next !== null, fieldOrder: order }, pixels)`. `render` sends what `drawPlan` says and returns one constant object for every call, typed as the canvas. `gpuMs` is null; `dispose` does nothing.
- `keptPlanes` gives `format: 'NV12'`, `width` and `height` 0, empty `data` and `layout`.
- `add` puts the entry in a list sorted by time; while the list is longer than `REORDER` its earliest *enters*. An entry not later than the last one entered is given up (`vtForget`), and counted. An entry enters the deinterlacer with `push({ planes, timestampUs: us, durationUs: 0, flags, displayWidth: 0, displayHeight: 0 })` when `freeSlots() > 0` and nothing waits; else it waits (*parked*), in order, as `InterlacedVideo` parks frames.
- Parked entries are pushed from `pump` and at the end of `add`, never from inside `onPictures` (the deinterlacer is in the middle of its own loop there).
- `onPictures`: for each picture `deinterlacer.render(p)`, `vtShow(p.timestamp, p.duration)`, `p.close()`. Then the mode: when `stats.mode` or the field order has changed since the last line, `log('deinterlace: video, top field first')` (or `film`, `progressive`; `bottom field first`).
- The rate: the step from the last picture shown to this one. Steps within 500 µs of each other are equal. Once `RATE_PICTURES` equal steps have come in a row and no rate is asked yet, `vtRate(1e6 / step)`. With a rate asked, another is asked once an unbroken run of equal steps, none equal to the asked one, spans `RATE_HOLD_US` from its first picture to its last. A `reset` breaks a run and keeps the rate asked.
- `flush`: every entry still in the list enters, in order; then a mark waits behind the parked entries, and when it is reached `deinterlacer.flush()` runs. With nothing parked that is at once.
- `reset`: the list and the parked go; a flush waiting settles; `deinterlacer.reset()`; `backend.abandon('reset')`; `vtDeinterlaceReset()`.
- A failure (the app's news, a rejected flush, `deinterlacer.error` after a push): once, `failure` is set, `log('Deinterlacing off for this stream: <why>')`, `vtDeinterlaceReset()`, and a flush waiting settles.

- [ ] **Step 1: Failing tests.** A helper `feed(over?)` makes `fakeNatives`, an `InterlacedFeed` at `NTSC_FRAME_US` and `pumpAll()`, which pumps and yields to promises until nothing more changes. `simulate(frames)` sets `fake.deinterlace.counts = (_, cur) => countsFor(simMetrics(frames)[fake.deinterlace.indexOf(cur)]!, FAKE_PIXELS)`, and adds one unit a frame at `evenTimestamps`, flags `orderFlags('tff')`.

```ts
it('binds pictures in time order whatever order their units came in', async () => {
  // decode order I P B B P B B …: times 0, 3, 1, 2, 6, 4, 5, … (x frame)
  // after 30 units: the times bound, in order of the vtBind calls, are ascending with none missing but the last REORDER
});
it('gives up a unit earlier than one already entered', () => {});          // vtForget <us>, no vtBind for it
it('draws and shows a picture as soon as it is decided, then lets its slots go', async () => {
  // every vtShow is preceded by exactly one draw call; freeSlots() is back to DEINTERLACE_RING after flush
});
it('shows two pictures a frame for video, half a frame apart', async () => {
  simulate(videoFrames(0, 40)); await f.flush(); await pumpAll();
  expect(shown.length).toBe(80);
  expect(steps(shown).every((s) => Math.abs(s - NTSC_FRAME_US / 2) < 1)).toBe(true);
  expect(shown.every((p) => p.drawn.startsWith('vtDrawField'))).toBe(true);
  expect(fake.logged).toContain('deinterlace: video, top field first');
});
it('shows film at its own 24 pictures a second, by rows', async () => {
  simulate(telecine(0, 60)); await f.flush(); await pumpAll();
  // after the lock every step is FILM_FRAME_US within 1, every draw is vtDrawRows, and the log says film
});
it('makes every frame pictures when the stream ends, and a single frame too', async () => {});  // 1 unit, flush: >= 1 picture shown
it('keeps units that find the ring full, and pushes them when a slot is free', async () => {
  // answering = false: after REORDER + DEINTERLACE_RING + 3 units, exactly DEINTERLACE_RING binds; answering = true and pumpAll: the rest, in order
});
it('ends a stream after the units that waited for a slot', async () => {});  // flush with parked units: all shown, in order
it('shows nothing from before a seek', async () => {
  // 20 units, answering = false, reset(), answering = true, pumpAll: no vtShow; calls end with vtDeinterlaceReset; a flush pending has settled
});
it('stops once when the app fails, and says why', async () => {
  // failure = 'no picture for 5': after pump, f.failure is that, one log line, add() makes no call
});
it('stops when a measurement fails', async () => {});                        // counts = () => null
it('asks the television for the rate once thirty pictures are evenly spaced', async () => {
  simulate(videoFrames(0, 40)); …; expect(fake.deinterlace.rates).toEqual([expect.closeTo(59.94, 2)]);
});
it('asks for film’s rate, not the rate of the frames that went out before the lock', async () => {
  simulate(telecine(0, 80)); …; expect(fake.deinterlace.rates).toEqual([expect.closeTo(23.976, 2)]);
});
it('asks for another rate only after ten seconds of it', async () => {
  // telecine for 20 s, video for 5 s, telecine again: one rate. telecine for 20 s, then video for 12 s: 23.976, then 59.94
});
```

  For `nativeBackend` alone: `upload(3, keptPlanes(500, 'bt709'))` calls `vtBind 3 500`; `measure(null, 2, 3, 'tff')` calls `vtMeasure 1 2 2 3` and, settled with `countsFor(m, 100)`, resolves to metrics whose `combMatchPrev` equals `combWoven` and `diffPrev` is 1 (a missing previous frame); `settle([[1, null, 0]])` rejects; `render({ kind: 'match', with: 'next' }, { prev: 1, cur: 2, next: 3 }, 'tff', 'bt709', false)` calls `vtDrawRows 3 2`; `render` of an interpolated bottom field with `cheap` calls `vtDrawField 1 2 3 1 0 false true`.
- [ ] **Step 2:** `npx vitest run tvos/js/deinterlace.test.ts`. Expected: FAIL, no module.
- [ ] **Step 3:** Implement. **Step 4:** **types**, **tv**. Expected: pass.
- [ ] **Step 5:** Commit `feat(tvos): the engine's deinterlacer fed from the app's kept pictures`.

### Task 5: the stand-in takes an interlaced stream another way

**Files:** Modify `tvos/js/engine-parts.ts` (`hardwareVideo`), `tvos/js/engine-host.ts`, `tvos/js/unit-harness.ts`,
`tvos/js/engine-parts.test.ts`, `tvos/js/engine-host.test.ts`.

**Interfaces — consumes** `InterlacedFeed`, `DEINTERLACE_DELAY` (Task 4), `recordedUnits` (Task 2), and of
`@seikou/bdmv/codecs/h264`: `analyzeAvc`, `avcIsInterlaced`, `avcTiming`, `avcPicStruct`; of the engine
`flagsFromPicStruct`, `matrixFromCoefficients`, `matrixByHeight`. **Produces:**

```ts
/** What the stand-in needs to deinterlace. */
export interface DeinterlaceHost {
  readonly native: DeinterlaceNatives;
  readonly nowMs: () => number;
  readonly log: (line: string) => void;
}
/** WebCodecs' decoder over the app's, with what the app's frame loop gives it. */
export interface NativeVideo extends VideoCodecApi {
  /** Takes what the app's deinterlacer has to tell. Each frame and between frames. */
  pump(): void;
}
/** … as today; with `deinterlace`, an interlaced H.264 stream is deinterlaced. Without it every stream is shown as decoded. */
export function hardwareVideo(native: VideoNatives, held?: number, deinterlace?: DeinterlaceHost | null): NativeVideo;
```

`createNativeEngine` passes `{ native, nowMs: time, log: native.log }`, and calls `pump()` in `frame()` (after
`http.pump()`) and in `idle()`.

Decisions:
- Only for H.264, and only with `deinterlace`: at a unit whose `analyzeAvc(data).sps` is not null and differs in bytes from the last one seen, the decision is taken again: `interlaced = avcIsInterlaced(sps) && native.vtCanDeinterlace()` (in that order, so a progressive stream never asks). `timing = avcTiming(sps)`.
- A decoder has at most one `InterlacedFeed`, made at the first interlaced parameter set, with `frameDurationUs` `2e6 * timing.tickSeconds`, or `1_001_000 / 30` without timing. At a later parameter set that differs, the feed is flushed (not awaited): its frames become pictures, and interlaced units after it start a new stream in the same feed.
- While the stream is interlaced and the feed has not failed: `vtKeep(data, timestamp, key)`, then `feed.add(timestamp, flagsFromPicStruct(avcPicStruct(data, timing)), matrixFromCoefficients(timing.matrixCoefficients) ?? matrixByHeight(1080))`. Otherwise `vtDecode`, exactly as today.
- The engine hears of `held + DEINTERLACE_DELAY` pictures late while units are kept, `held` otherwise; the first picture of a stream is still told at once.
- `flush()`: tells the engine of every picture inside, awaits `feed.flush()` when units are kept, then `vtDrain()`.
- `reset()`: as today, and `feed.reset()` when there is a feed. `close()` resets the feed too. `create` calls `vtFlush()` as today and nothing of the deinterlacer.
- Once the feed has failed, every later unit of this decoder goes to `vtDecode`.
- `pump()` pumps the feed of the decoder made last.

- [ ] **Step 1: Failing tests.** `play(units, over?)` makes `fakeNatives`, `hardwareVideo(natives, 2, { native: natives, … })`, a decoder configured `avc1.640029` (or `hvc1…`), and decodes the units, pumping after each.

```ts
it('gives a progressive stream and an HEVC stream to the app exactly as before', async () => {
  for (const [disc, playlist] of [['disc1', '00000'], ['disc-hevc-sdr', '00000']] as const) {
    const units = await recordedUnits(disc, playlist, 40);
    const before = calls(hardwareVideo(recorder, 2), units);                 // every native call, by name and arguments
    const after = calls(hardwareVideo(recorder, 2, host), units);
    expect(after).toEqual(before);                                           // not one deinterlacing call, vtCanDeinterlace included
  }
});
it('keeps every unit of an interlaced stream, and tells the engine of its pictures later', async () => {
  const units = await recordedUnits('disc-interlaced', '00000', 40);
  // fake.deinterlace.kept equals the units' times; decoded is empty; the engine has heard of 1 + (40 - 1 - (2 + DEINTERLACE_DELAY)) pictures
});
it('gives each picture its unit’s field order', async () => {});          // playlist 00001: log says bottom field first
it('shows an interlaced stream as decoded where the app cannot deinterlace', async () => {});   // can = false: decoded only
it('goes back to showing pictures as decoded from the unit after a failure', async () => {
  // failure after 20 units: units 21.. go to vtDecode; the log has one "Deinterlacing off" line
});
it('shows the last frames when the stream ends', async () => {
  // 20 units of video counts, flush(): the last call is vtDrain, and the last picture shown has the latest unit's time or half a frame after it
});
it('shows a still: one key unit, then the end', async () => {});             // 1 unit, flush(): one or two pictures shown at its time
it('forgets the stream at a seek and starts again', async () => {});         // reset(): vtDeinterlaceReset and vtFlush; the next units bind from scratch
it('ends the stream at another parameter set, and goes on', async () => {}); // 00000's units then 00001's: every unit kept, pictures of both, in time order
```

  In `engine-host.test.ts`, through the real engine with `fake.deinterlace.counts` from `simMetrics`:

```ts
it('plays an interlaced disc with a picture a field', async () => {
  // disc-interlaced 00000, video counts, run 2500 ms: state playing; shown pictures ascend in time, more than 100 of them;
  // every one is within 1.5 s of the picture clock; rates is [59.94]; nothing in the log says "Deinterlacing off"
});
it('plays its film at 24', async () => {});                                  // 00002 with telecine counts: log has "deinterlace: film", rates [23.976]
it('stays paused on a picture after a seek', async () => {});                // pause, seek to 2 s, run 1 s: at least one picture shown at or after 2 s, none before
```

- [ ] **Step 2:** `npx vitest run tvos/js/engine-parts.test.ts tvos/js/engine-host.test.ts`. Expected: the first test passes (nothing changed yet), the rest FAIL.
- [ ] **Step 3:** Implement; `recordedUnits` records `vtKeep` too. **Step 4:** **types**, **tv**. Expected: pass.
- [ ] **Step 5:** Commit `feat(tvos): an interlaced stream goes through the deinterlacer`.

  (The app still answers that it cannot, so nothing changes on a television yet.)

### Task 6: under load

**Files:** Modify `tvos/js/deinterlace.ts`, `tvos/js/engine-parts.ts`, `tvos/js/engine-host.ts` and their tests.

**Interfaces — consumes** `PacingMonitor` (`@seikou/engine/deinterlace/pacing-monitor`), `Deinterlacer.notePacing`,
`restartPacing`, `returnToFieldRate`. **Produces:**

```ts
// InterlacedFeed
/** One frame of the app's loop: what the pictures shown since the last one say of the pacing. */
tick(playing: boolean): void;
/** The viewer seeked or skipped a chapter: video goes back to a picture a field. */
userSeek(): void;
// NativeVideo: the same two, passed to the feed of the decoder made last
// NativeEngine
/** The viewer seeked or skipped a chapter. */
userSeek(): void;
```

Decisions:
- `pump` adds up `shown` and keeps the largest `lateUs` since the last `tick`. `tick` hands `PacingMonitor.observe` `{ nowMs: deps.nowMs(), playing, shownLateUs: shown > 0 ? lateUs : null, durationUs: <the last picture's duration, or half a frame>, dropped: 0 }`, and does what `InterlacedVideo.observePacing` does with the verdict: `restart` is `restartPacing()`, `skip` nothing, otherwise `notePacing(verdict === 'late')`.
- `reset` and a settled `flush` call the monitor's `settle()`.
- `createNativeEngine.frame()` calls `video.tick(state === 'playing')` after the player's tick, and not while held. `makeController`'s `give` calls `native.userSeek()` before it hands the player a `seek`, `nextChapter` or `prevChapter` command. (A seek the disc refuses also goes back to field rate, which the site's does not; the device steps down again after a window if it must.)

- [ ] **Step 1: Failing tests** (`deinterlace.test.ts`), ticking every 16 ms with video counts and one unit a frame:

```ts
it('draws fields the cheap way once pictures keep coming late', async () => {
  fake.deinterlace.lateUs = 100_000;
  // after 4 s of ticks while playing: stats.fallback is true and the draw calls from then on end "true"
});
it('goes to a picture a frame when that is not enough, and back at the viewer’s seek', async () => {
  // 12 s more: stats.frameRate true, steps are a whole frame; userSeek(): frameRate false, fallback still true
});
it('does not count pictures a few milliseconds late, or anything while paused', async () => {});   // lateUs 5_000 for 20 s; lateUs 100_000 with playing false
it('starts counting again after a seek', async () => {});                    // 1.5 s late, reset(), 1.5 s late: no fallback
```

  `engine-host.test.ts`: `controller.seek(…)` on an interlaced disc calls `userSeek` once (spy), `controller.pause()` does not.
- [ ] **Step 2:** Run both files. Expected: FAIL. **Step 3:** Implement. **Step 4:** **types**, **tv**. Expected: pass.
- [ ] **Step 5:** Commit `feat(tvos): the deinterlacer steps down when its pictures come late`.

---

## Part C: the app

Read the Findings first. Where F3 or F4 says no, the simulator's way round goes behind
`#if targetEnvironment(simulator)` in `Deinterlace.swift`'s two functions that make plane textures and nowhere else.

### Task 7: pictures that are kept

**Files:** Create `tvos/app/Sources/Player/KeptPictures.swift`, `tvos/app/Tests/KeptPicturesTests.swift`. Modify
`tvos/app/Sources/Player/Decoder.swift`, `Video.swift`.

**Interfaces — produces:**

```swift
/** Where a decoded picture goes: to the screen in display order, to the kept pictures, or nowhere (decoded for the pictures after it). */
enum PictureRoute { case show, keep, discard }

/** Decoded pictures by their time, for the deinterlacer: wanted from the moment their unit is handed to the decoder. */
final class KeptPictures {
    /** The unit of `us` has gone to the decoder. */
    func want(_ us: Double)
    /** The decoder's answer for `us`: its picture, or nil when it failed. Ignored unless wanted. */
    func arrived(_ us: Double, _ picture: CVPixelBuffer?)
    /** The picture of `us`, waiting up to `timeout` for it; it is no longer kept. Nil when it failed, never came, is not wanted, or `reset` ran meanwhile. */
    func take(_ us: Double, timeout: TimeInterval = 2) -> CVPixelBuffer?
    func forget(_ us: Double)
    /** Drops everything, and wakes whoever waits in `take`. */
    func reset()
    /** Whether the picture of `us` is wanted and has not come. */
    func awaits(_ us: Double) -> Bool
    /** Pictures held now. */
    var count: Int { get }
}

// OwnDecoder
/** Kept pictures go here; set by the deinterlacer. */
var kept: KeptPictures?
func submit(_ sb: CMSampleBuffer, _ fmt: CMVideoFormatDescription, ptsUs: Double, route: PictureRoute = .show)

// VideoOut
func decode(_ p: UnsafePointer<UInt8>, _ n: Int, ptsUs: Double, key: Bool, hevc: Bool = false, keep: Bool = false)
```

Decisions:
- A session is made with today's attributes unless the unit that makes it is kept; then it also asks for `kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange` and `kCVPixelBufferMetalCompatibilityKey`. A format whose first unit was shown and whose later one is kept gets a new session (drained first), and not the other way round.
- `submit` with `.keep` calls `kept.want(ptsUs)` before the frame goes to the decoder; `arrived` gives `.keep` pictures to `kept.arrived` (nil on a failure, and nothing after a `flush`: the generation), drops `.discard` ones, and treats `.show` as today.
- `VideoOut.decode` with `keep`: the unit does not count toward `askRate`, and its sample is remembered in `gop` with its route.
- `VideoOut.flush()` also resets the kept pictures.

- [ ] **Step 1: Failing tests** (`KeptPicturesTests`, with 16 x 16 pixel buffers made in the test):

```swift
func testAPictureIsTakenOnceItHasCome()                  // want, arrived on another queue 50 ms later, take returns it; count 0 after
func testTakeGivesUpAfterItsTimeout()                    // want, take(timeout: 0.05) is nil within 0.2 s
func testAFailedPictureIsNotWaitedFor()                  // want, arrived(us, nil), take returns nil at once
func testAResetWakesWhoeverWaits()                       // take(timeout: 5) on a queue, reset(): nil within 0.2 s
func testWhatIsNotWantedIsNotKept()                      // arrived without want: count 0; forget then arrived: count 0
func testAwaitsOnlyWhatHasNotCome()
func testKeptPicturesComeFromTheDecoderInTheFormatAskedFor()   // INTERLACED_UNITS, skips without and where F1 is no: VideoOut().decode(…, keep: true) for 48 units; all 48 taken by time, each 420v, 1920 wide, IOSurface-backed
func testAShownStreamsSessionIsMadeAsBefore()            // the attributes for route .show are exactly [kCVPixelBufferIOSurfacePropertiesKey: [:]]
```

  The last needs the attributes out of `submit`: a `static func attributes(keeping: Bool) -> [CFString: Any]` on `OwnDecoder`.
- [ ] **Step 2:** **xcode**, **swift** `KeptPicturesTests`. Expected: FAIL to build. **Step 3:** Implement.
- [ ] **Step 4:** **units**, `TEST_RUNNER_INTERLACED_UNITS=/tmp/interlaced-units.bin` **swift** `KeptPicturesTests`, then **swift** `PlayerTests`. Expected: pass.
- [ ] **Step 5:** Commit `feat(tvos): the decoder keeps an interlaced stream's pictures by their time`.

### Task 8: measuring on the GPU

**Files:** Create `tvos/app/Sources/Player/Deinterlace.swift`, `Deinterlace.metal`,
`tvos/app/Tests/DeinterlaceTestFrames.swift`, `DeinterlaceMeasureTests.swift`.

**Interfaces — consumes** `KeptPictures` (Task 7), the fixture (Task 2). **Produces:**

```swift
/** The app's side of deinterlacing: slots of kept pictures, and a queue that measures and draws them in the order asked. */
final class Deinterlace {
    /** Nil without a Metal device, or when a shader does not build. */
    static let shared: Deinterlace? = MTLCreateSystemDefaultDevice().flatMap { Deinterlace(device: $0) }
    init?(device: MTLDevice, slots: Int = 10)
    let kept = KeptPictures()
    /** Called, on any thread, when `take` has something new. */
    var onNews: (() -> Void)?

    /** Queued: the kept picture of `us` into `slot`. A picture that does not come, or is not 8-bit 4:2:0 video range, is a failure. */
    func bind(slot: Int, us: Double)
    /** Queued: `picture` into `slot` (tests, and `bind`). */
    func bind(slot: Int, picture: CVPixelBuffer)
    /** Queued: the ten counts of slot `cur` against `prev` and `next`, answered under `id` when the GPU is done. */
    func measure(id: Int, prev: Int, cur: Int, next: Int)
    /** Queued: forgets every slot and kept picture. Calls queued before it and not yet done are skipped. */
    func reset()
    /** What there is to tell since the last call. */
    func take() -> News
    struct News { var answers: [(id: Int, counts: [UInt32]?, pixels: Int)]; var failure: String; var shown: Int; var lateUs: Double }
    /** Waits until every call queued so far is done and answered (tests). */
    func settle()
}
```

`DeinterlaceTestFrames.swift` (test target): `Fixture.load()` reads the two files from the test bundle, and
`Fixture.frame(_ i: Int) -> CVPixelBuffer` and `Fixture.buffer(at offset: Int) -> CVPixelBuffer` make `420v`,
IOSurface-backed, Metal-compatible buffers of its bytes; `bytes(of: CVPixelBuffer) -> [UInt8]` gives a buffer's two
planes back, rows packed.

`Deinterlace.metal` (LGPL-3.0, Seikou's own: a port of the three measuring passes in
`packages/engine/src/deinterlace/gl-backend.ts`, which are original code) holds three compute kernels: `measureBlocks`
(one thread an 8 x 8 block of the luma: the five comb counts and the sum of differences, six words a block, by
`combSign` over three neighbouring columns as `BLOCK_FRAGMENT` has it), `measureCells` (one thread a 64 x 64 cell: the
sums of its blocks) and `measureFinal` (one thread: the largest 2 x 2 window of each of the five, the four totals and
the difference sum, as `FINAL_FRAGMENT` has them, ten words in the order `metricsFromCounts` reads). Its header says
which TypeScript file each kernel must equal.

Decisions:
- One serial `DispatchQueue`. Every queued call carries the generation it was queued in and does nothing when `reset` has bumped it since.
- A slot keeps its `CVPixelBuffer` and the two `CVMetalTexture`s until it is bound again or reset.
- `measure` commits its command buffer and returns; the completed handler copies the ten words out of the shared buffer, appends the answer under a lock and calls `onNews`. A command buffer that ends in an error answers `counts: nil`. Result buffers are reused.
- A failure (`bind` without a picture, a slot that is empty, a texture that cannot be made) is recorded once, told at the next `take`, and every call after it is skipped until `reset`.

- [ ] **Step 1: Failing tests:**

```swift
func testCountsEqualTheEnginesOnTheSameFrames() throws {
    let f = try Fixture.load(), d = try XCTUnwrap(Deinterlace(device: try XCTUnwrap(MTLCreateSystemDefaultDevice())))
    for i in 0..<f.frames { d.bind(slot: i, picture: f.frame(i)) }
    for (k, m) in f.measures.enumerated() { d.measure(id: k, prev: m.prev, cur: m.cur, next: m.next) }
    d.settle()
    let news = d.take()
    XCTAssertEqual(news.failure, "")
    for (k, m) in f.measures.enumerated() { XCTAssertEqual(news.answers.first { $0.id == k }?.counts, m.counts, "measure \(k)") }
    XCTAssertEqual(news.answers.first?.pixels, 136 * 72)
}
func testAMeasurementDoesNotWaitForTheGPU()             // measure returns before onNews fires (an expectation fulfilled later), and take() is empty right after the call or holds the answer, never blocks
func testAnEmptySlotIsAFailureNotACrash()               // measure of slot 9 never bound: failure is not "", later calls are skipped
func testAResetSkipsWhatWasQueuedBeforeIt()             // bind, measure, reset, settle: no answer
func testAPictureInAnotherFormatIsAFailure()            // a 32BGRA buffer bound: failure names the format
```

- [ ] **Step 2:** **xcode**, **swift** `DeinterlaceMeasureTests`. Expected: FAIL to build. **Step 3:** Implement.
- [ ] **Step 4:** **swift** `DeinterlaceMeasureTests`. Expected: pass, every count equal.
- [ ] **Step 5:** Commit `feat(tvos): the field measurements in Metal, equal to the engine's counts`.

### Task 9: drawing, and the licence's record

**Files:** Create `tvos/app/Sources/Player/DeinterlaceBwdif.metal`, `tvos/NOTICE`,
`tvos/app/Tests/DeinterlaceDrawTests.swift`. Modify `Deinterlace.swift`, `Deinterlace.metal`,
`scripts/licence-check.sh`.

**Interfaces — produces:**

```swift
// Deinterlace
/** Queued: a new picture with rows 0, 2, … of each plane from slot `even` and rows 1, 3, … from `odd`. */
func drawRows(even: Int, odd: Int)
/** Queued: a new picture of one field of `cur`, the other rows interpolated as the site's bwdif shader does, or with `cheap` averaged. */
func drawField(prev: Int, cur: Int, next: Int, parity: Int, dspParity: Int, intra: Bool, cheap: Bool)
/** The picture drawn last and not yet shown, once the GPU has finished it (tests; `settle` first). */
var drawn: CVPixelBuffer? { get }
```

Decisions:
- The output is a buffer of a `CVPixelBufferPool` of the slots' size, `420v`, IOSurface-backed and Metal-compatible, made at the first draw and again when the size changes. Each draw is two render passes, luma and chroma, into the buffer's plane textures.
- `Deinterlace.metal` gains the vertex function both passes share and `rowsFragment` (a row from one of two textures by its parity; the chroma plane by the chroma row's parity).
- `DeinterlaceBwdif.metal` is the port of `packages/engine/src/deinterlace/gl-shaders.ts`: `filterIntra`, `filterLine` and `pixel`, in whole numbers, for one component (luma) and two (chroma), with `u_parity`, `u_dspParity`, `u_intra`, `u_cheap` and the plane's size as its uniforms. Its header is that file's, word for word, but for the line that says what it was ported to: `Ported to the Metal Shading Language (8-bit planes only, one fragment per output pixel) and modified for Seikou, 2026.` Its SPDX line is `LGPL-2.1-or-later`.
- The new buffer takes the attachments of `cur`'s (or `even`'s) buffer that are marked to propagate, less `kCVImageBufferFieldCountKey` and `kCVImageBufferFieldDetailKey`.
- A draw that fails is a failure as in Task 8.
- **The record.** `tvos/NOTICE` is new, in the packages' form, and is the one record for the app:

```
Seikou's Apple TV app
Copyright (C) 2026 Seikou contributors. LGPL-3.0-or-later (LICENSE, COPYING at the repository's root).

FFmpeg (https://ffmpeg.org), LGPL-2.1-or-later (LICENSES/LGPL-2.1.txt at the repository's root)
  Copyright (C) 2016 Thomas Mundt <loudmax@yahoo.de> (libavfilter/bwdifdsp.c, vf_bwdif.c)
  Copyright (C) 2006-2011 Michael Niedermayer <michaelni@gmx.at> and 2010 James Darnley
    <james.darnley@gmail.com> (YADIF, which bwdif is based on)
  Copyright (C) 2012 British Broadcasting Corporation (Weston 3 Field Deinterlacing algorithm, in bwdif)
  Derived files:
    Player/DeinterlaceBwdif.metal from libavfilter/bwdifdsp.c (ff_bwdif_filter_intra_c, ff_bwdif_filter_line_c,
                          ff_bwdif_filter_edge_c) and libavfilter/vf_bwdif.c (filter_slice), FFmpeg n9.0.2, by way
                          of packages/engine/src/deinterlace/gl-shaders.ts
  Deinterlace.metal (the field measurements and the rows pass) is original code; it contains no FFmpeg code.
```

  `scripts/licence-check.sh` learns three things: its header scan lists `'*.metal'` beside `'*.c'` (line 48); its
  derived-path pattern takes a path ending `.metal` (line 58); and its list of NOTICEs gains
  `tvos/NOTICE:tvos/app/Sources` (line 65). Its header comment says so.

- [ ] **Step 1: Failing tests:**

```swift
func testEveryPictureEqualsTheEnginesByteForByte() throws {
    // bind the five frames; for each fixture picture: drawRows or drawField from its plan and cheap, settle,
    // XCTAssertEqual(bytes(of: d.drawn), bytes(of: f.buffer(at: p.offset)), p.name)
}
func testAPictureKeepsItsSourcesColourAndShapeButNotItsFields() throws {
    // the source frame carries YCbCrMatrix ITU_R_601_4, ColorPrimaries SMPTE_C, TransferFunction ITU_R_709_2, PixelAspectRatio 10:11,
    // FieldCount 2 and FieldDetail: the drawn buffer has the first four equal, and neither of the last two
}
func testThePictureIsANewBufferEachTime()               // two draws: different IOSurfaces, and the first still holds its bytes
func testADrawFromAnEmptySlotIsAFailure()
```

  and the licence check, failing first: with `tvos/NOTICE` and the script's change in place and the shader not yet
  written, **licence** fails with `tvos/NOTICE lists Player/DeinterlaceBwdif.metal as derived, but … does not exist`.
- [ ] **Step 2:** **licence** (FAIL as said), **xcode**, **swift** `DeinterlaceDrawTests` (FAIL to build). **Step 3:** Implement.
- [ ] **Step 4:** **licence** (the count of derived files is one more than before), **swift** `DeinterlaceDrawTests` and `DeinterlaceMeasureTests`. Expected: pass, every byte equal. Then, to see the check bite: change the shader's SPDX line to `LGPL-3.0-or-later`, **licence** fails naming it, change it back.
- [ ] **Step 5:** Commit `feat(tvos): deinterlaced pictures drawn in Metal, the field pass ported from bwdif`.

### Task 10: showing at a time, the rate, coming back, and the natives

This is the commit that turns the feature on.

**Files:** Modify `tvos/app/Sources/Player/Deinterlace.swift`, `Video.swift`, `PlayerNatives.swift`,
`tvos/app/Sources/ScriptHost.swift`, `tvos/app/Tests/NativesTests.swift`, `CHANGELOG.md`. Create
`tvos/app/Tests/DeinterlaceShowTests.swift`.

**Interfaces — produces:**

```swift
// Deinterlace
/** Where a finished picture goes, and the picture clock's time and whether it runs: the layer and its timebase unless a test says otherwise. */
var present: (CMSampleBuffer) -> Void
var clock: () -> (us: Double, running: Bool)
/** Queued: the picture drawn last goes to the screen for `us`, lasting `durationUs`. */
func show(us: Double, durationUs: Double)
/** The layer has dropped what it held: the pictures shown and not yet due, with the last that was, go to it again. */
func showAgain()
/** Counts for `VideoOut.status()`. */
func status() -> String

// VideoOut
/** Asks the television for `fps` pictures a second, with the format of the picture shown last by the deinterlacer. */
func ask(rate fps: Double)
```

Natives (`PlayerNatives.swift`, in place of Task 3's stubs), each a line: `vtCanDeinterlace` is
`Deinterlace.shared != nil`; `vtKeep` is `VideoOut.shared.decode(…, keep: true)`; `vtBind`, `vtForget`, `vtMeasure`,
`vtDrawRows`, `vtDrawField`, `vtShow`, `vtDeinterlaceReset` call `Deinterlace.shared`; `vtRate` calls
`VideoOut.shared.ask(rate:)`; `vtDeinterlaceTake` gives `[[[id, Uint32Array or null, pixels], …], failure, shown, lateUs]`.
`ScriptHost.install` sets `Deinterlace.shared?.onNews` to wake the script's thread, as it sets `net.onDone`.

Decisions:
- `show` makes a sample of the drawn buffer with the time and duration, hands it to `present`, counts it, and notes how late it was: the clock's time less `us` when the clock runs and that is positive, else 0. `take` reports the count and the latest lateness since the last take. The first picture shown after a flush sets a parked picture clock to its time, as the first unit does today.
- It remembers the samples whose time the clock has not reached, and the latest one it has; `showAgain` presents those again in order. `reset` forgets them.
- `VideoOut.resume()`: as today for a stream that is shown. For units that were kept, the samples since the last key picture are decoded again with `.keep` where `kept.awaits` their time and `.discard` otherwise, and then `showAgain()`.
- `VideoOut.flush()` resets the deinterlacer; `clear()` too.
- `ask(rate:)` sets `rate` and the display criteria as `askRate` does, and only that; kept units never reach `askRate` (Task 7).
- `status()` appends the deinterlacer's: pictures kept, bound, drawn, shown, shown late, and the worst time from `measure` to its answer.
- A bind whose picture does not come within 2 s is a failure (Task 8); the script then shows the stream as decoded.

- [ ] **Step 1: Failing tests** (`DeinterlaceShowTests`, with `present` collecting and `clock` set by the test):

```swift
func testAPictureIsShownAtItsTimeForItsDuration()        // bind, drawRows, show(us: 2_000_000, durationUs: 16_683): one sample, pts 2 s, duration 16_683 µs, its image buffer the drawn one
func testShowingWithNothingDrawnIsAFailure()
func testHowLateAPictureWasIsTold()                      // clock (2.1 s, running): lateUs 100_000, shown 1; clock stopped: 0; clock earlier: 0
func testComingBackShowsWhatWasNotDueAndTheLastThatWas() // shown at 1, 2, 3, 4 s, clock at 2.5 s: showAgain presents 2, 3 and 4 s, in order
func testASeekForgetsThePicturesShown()                  // reset, showAgain: nothing
func testTheTelevisionIsAskedOnlyWhenTold() throws       // a Modes stand-in as in PlayerTests: 40 kept units decoded set no criteria; ask(rate: 59.94) sets 59.94
func testAPictureThatNeverComesStopsItWithinItsTimeout() // kept.want(5), bind(slot: 0, us: 5) with the timeout set to 0.1 s: failure "no picture for 5"
```

  `NativesTests`: `vtCanDeinterlace()` is now true in the simulator, and a script that calls
  `vtDeinterlaceReset(); vtDeinterlaceTake()` gets an array of four with no answers.
- [ ] **Step 2:** **xcode**, **swift** `DeinterlaceShowTests`. Expected: FAIL to build. **Step 3:** Implement.
- [ ] **Step 4:** **swift** (the whole scheme). Expected: pass, the snapshot tests untouched.
- [ ] **Step 5:** Add under `## Unreleased`, `### Added`, in `CHANGELOG.md`:
  `- **Apple TV, interlaced video:** the Apple TV app now deinterlaces interlaced discs (1080i, 480i and 576i in H.264) at Original quality, as the site does: live footage is shown at 60 or 50 pictures a second, and film carried in an interlaced stream at its own 24, with the television asked for that rate. Moving edges no longer show combs.`
  Commit `feat(tvos): interlaced video is deinterlaced on the television`.

---

## Part D: the whole of it, and the documents

### Task 11: an interlaced disc, end to end in the simulator

**Files:** Create `tvos/app/RemoteTests/DeinterlaceRemoteTests.swift`. Modify `tvos/tools/sim-e2e.ts`.

**Interfaces — consumes** the stand-in's title "Willow Gate Dawn", which is `fixtures/synthetic/disc-interlaced`
(`tests/e2e/nas-server.ts:65`), and the script's log lines (Task 4): `deinterlace: video, top field first`,
`Deinterlacing off for this stream: …`. **Produces:** `DeinterlaceRemoteTests/testAnInterlacedDiscPlays` in `NAS_TESTS`,
and in `sim-e2e.ts` `ownLines(results: string, code: string): string[]` (the app's own lines, which `screensOf` now
reads its screens from) and a constant `SIMULATOR_DECODES_INTERLACED` set from finding F1.

- [ ] **Step 1: Failing test and check.** The test: `pair()`, `open("Willow Gate Dawn")`, `play()`, `playsOn()`, three seconds, a screenshot `e2e-interlaced`, `leave()`. The check in `sim-e2e.ts`, after the other tests on the NAS:

```ts
const lines = ownLines(more, code);
if (SIMULATOR_DECODES_INTERLACED) {
  check(lines.some((line) => /^deinterlace: (video|film|progressive)/.test(line)), 'the interlaced disc went through the deinterlacer');
  check(lines.includes('deinterlace: video, top field first'), 'its first playlist was taken for video');
  check(!lines.some((line) => line.startsWith('Deinterlacing off')), 'the deinterlacer did not stop');
} else say('  skipped: the simulator does not decode interlaced video; the television is the proof');
```

- [ ] **Step 2:** With Task 10's natives turned back to the stubs in a scratch copy of `PlayerNatives.swift` (not committed), `npx tsx tvos/tools/sim-e2e.ts /tmp/tv-e2e`: FAIL at "went through the deinterlacer". Restore the file.
- [ ] **Step 3:** `npx tsx tvos/tools/sim-e2e.ts /tmp/tv-e2e`. Expected: `passed`. Look at `e2e-interlaced.png`: the white bar's edges are clean, where the same frame woven shows teeth.
- [ ] **Step 4:** If the playlist the title starts is not taken for video, read the log for what it was taken for before changing anything: the title's main playlist decides which of the fixture's four it is, and the check names the one found.
- [ ] **Step 5:** Commit `test(tvos): an interlaced disc through the deinterlacer, end to end in the simulator`.

### Task 12: the documents

**Files:** Modify `tvos/README.md`, `docs/known-issues.md`, `docs/roadmap.md`, `CLAUDE.md`,
`docs/superpowers/specs/2026-12-26-apple-tv-deinterlacing-design.md` (its status line).

- [ ] **Step 1:** `tvos/README.md`: under "What it does", "Playing" gains a sentence (interlaced video is deinterlaced as on the site, and the television asked for the pictures' rate); the "Deinterlacing" line leaves "What is not built", and in its place: no switch to turn it off, and MPEG-2 and VC-1 as before. The build section names `Deinterlace.metal` and `DeinterlaceBwdif.metal`, `tvos/NOTICE`, `npm run tvos:deinterlace-fixture`, and the **units** command for the tests that decode.
- [ ] **Step 2:** `docs/known-issues.md`, the Apple TV section: "Interlaced video is not deinterlaced" becomes what is so now: how it decides (the parameter set, not the clip's format), what was left out (no off switch; a step-down taken lasts until the stream's decoder is made again), what the Findings say the simulator does not prove, that field-coded (PAFF) discs are untested, the ten-second rule for the television's rate, and the seek a disc refuses going back to field rate. Then **what only the owner can check on the television**, as a list:
  combs gone on live footage (1080i concert or documentary); smooth pans on film carried as 1080i; sound in step
  with the picture through both; the television's mode following a change of cadence, and not flapping on a film with
  video inserts; a seek and a pause in interlaced video (the picture after the seek is whole, and a paused picture
  does not shimmer); a still menu background of an interlaced disc; coming back to the app in the middle of one.
- [ ] **Step 3:** `docs/roadmap.md`: the row "The Apple TV app's picture" keeps only the stills behind a Java menu; "deinterlacing in the Apple TV app" joins what is done, waiting for the owner's check on the television.
- [ ] **Step 4:** `CLAUDE.md`: a row in the table, `| Apple TV deinterlacing (the engine's deinterlacer over the app's kept pictures, measured and drawn in Metal) | \`2026-12-26-apple-tv-deinterlacing-design.md\` |`; in "Apple TV app", a sentence on `npm run tvos:deinterlace-fixture` and `tvos/NOTICE`; in Constraints' licensing, that `tvos/NOTICE` records the app's derived shader and the check reads `.metal` headers.
- [ ] **Step 5:** The spec's status line says it is built. `npx vitest run tests/documentation.test.ts`, **licence**, **tv**. Expected: pass.
- [ ] **Step 6:** Commit `docs: deinterlacing in the Apple TV app, and what the television must show`.

---

## Self-review

**The spec's sections, and where each is built.**

| Spec | Task |
|---|---|
| 2 goals: the site's rules; the layer shows the pictures; the rate asked; woven when it cannot | 4, 5; 10; 4, 10; 5, 10 |
| 2 non-goals and anti-goals: no rule in Swift or a shader; the site unchanged; progressive and HDR untouched | 1 (`drawPlan`), 3 (the natives take slots and numbers, never an op); 1's page test; 5's first test, 7's last |
| 5.1 which streams | 5 |
| 5.2 the script: names by time, order, upload, measure, render, parked, reset, flush, failure, the rate | 4, 5 |
| 5.3 the app: slots, measuring, drawing, showing, coming back, the licence | 7, 8, 9, 10 |
| 5.4 natives | 3, 10 |
| 6 under load | 6, 10 (lateness) |
| 7 what can go wrong: the simulator; a changed parameter set; memory; stills and ends | 2, 11; 5; Global Constraints' values; 4, 5 |
| 8 tests: script, Swift, end to end | 4-6; 7-10; 11 |
| 9 documents | 10 (changelog), 12 |
| 10 calls 7 to 13 | 1; 3, 4; 4; 5; 5; 4; 9 |

**Order.** No task consumes a later one: 1 (engine) → 2 (fixture uses `drawPlan`) → 3 (contract) → 4 (feed on the
contract) → 5 (stand-in on the feed) → 6 (pacing on both) → 7 (kept pictures) → 8 (measure on kept pictures and the
fixture) → 9 (draw) → 10 (show, natives) → 11 → 12. The app builds and behaves as before after every commit up to 10:
Task 3's stubs answer that the app cannot deinterlace, so Tasks 4 to 9 change nothing a viewer sees.

**Types, across tasks.** Slots are whole numbers from 0 on both sides; a missing neighbour never crosses to the app
(`nativeBackend` passes `cur` in its place, `drawPlan` likewise). Times are microseconds as numbers (`Double` in
Swift), the same value in `vtKeep`, `vtBind`, `vtForget` and `KeptPictures`, never rounded on the way. Counts are ten
`UInt32` in the one order: `metricsFromCounts` (engine), the fixture's `counts`, `countsFor` (fake), `measureFinal`
(Metal), `News.answers`. `DrawPlan`'s `field` has the seven things `vtDrawField` takes, in its order, with `cheap`
added by `Deinterlacer.render`. `DeinterlaceNews` is `[answers, failure, shown, lateUs]` in the fake, the stubs and
`vtDeinterlaceTake`. The log lines Task 11 reads are written in Task 4 and nowhere else.

**What stays open after the last task.** The owner's list in Task 12. Field-coded discs. Whatever a Finding left to
the television.
