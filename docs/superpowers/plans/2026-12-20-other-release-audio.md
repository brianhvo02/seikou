# Borrowed audio from another release Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** While an episode plays from one Blu-ray edition on the NAS, the Audio menu also offers the audio streams of the paired episode on another edition that add a language, and plays the picked one in step with the picture.

**Architecture:** The NAS gains a route that answers only the source packets of chosen PIDs from a span of a clip. The page asks the existing `other-release` route what the playing playlist can borrow, fetches the other disc's manifest, and hands the engine an offer. The engine names the offered streams from the other playlist's own stream table, and `PlaybackPipeline` reads the picked one through a second reader of packet spans, paced like the sub-path audio reader, with each unit's time moved by the line-up's offset.

**Tech Stack:** TypeScript; `@seikou/bdmv` (MPLS, CLPI, EP maps, `PesAssembler`, `parseSourcePacket`), `@seikou/engine` (`PlaybackPipeline`, `Player`, protocol), `@seikou/nas` (wire types), `server/` (Node, no native dependencies), React in `src/ui/`, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-19-other-release-tracks-design.md` (sections 4.3 and 4.4; stage 2 of section 5).

## Global Constraints

- Stage 2 is audio only. PG streams, the Subtitles menu, and remembering a pick across resume and Up next are later stages; nothing here may make them harder.
- `other = this + offset`: the other episode's frame `offsetFrames` shows this episode's frame 0, at `fpsNum/fpsDen`, on each side's own episode time. Only pictures are lined up; the other disc's audio keeps its own time stamps against its own picture.
- A track is offered only when the line-up is `ready`. `pending` and `refused` offer nothing playable.
- A viewer's connection never carries the other disc's video: borrowed reads go only through the streams route.
- PSR1 and PSR2 are the disc's and are left alone by a borrowed pick.
- A borrowed read that fails mid-play falls back to the disc's own track with a notice; the picture never stops.
- Streams route: at most eight PIDs; a PID the clip's program doesn't list is refused; any paired device may ask; packets are 192 bytes, in order, nothing else.
- An older NAS has neither route: the app then offers nothing and shows nothing.
- Names: `[<label>] English Dub` for English audio, `[<label>] <Language>` otherwise; a second stream in one language is numbered (`[<label>] English 2`).
- The repo is public: fixtures and tests use made-up names only. The library mounts are never written.
- Every new export has a doc comment; no comment names a task, stage or plan number; new files carry `SPDX-License-Identifier: LGPL-3.0-or-later`; run `npm run devsite:model` after changing `packages/*/src`.
- The user-facing change adds its line under `## Unreleased` in `CHANGELOG.md`.

## Review Focus

- A seek while a borrowed track plays: the borrowed reader must drop what it holds and ask again from the EP entry at or before the new time; no audio from before the seek may be handed on. (Task 4.)
- The start and end of an episode where only one side has picture (a logo in front of the other, a shorter tail): silence there, no error, and sound resumes inside the shared stretch. (Tasks 3 and 4.)
- A play-all on either side: the own side's stretch and the other side's stretch both start away from playlist time 0. (Task 3.)
- A quality level playing: the level's own audio must stop and the borrowed audio play at Original; switching back restores the level's audio. (Task 5.)
- A second device, or the WebRTC route: the streams read must work through `portFetch`, and a refreshed token must reach the borrowed reads too. (Tasks 1 and 6.)

---

### Task 1: The streams route on the NAS

**Files:**
- Create: `server/src/streams/packet-filter.ts`, `server/src/streams/packet-filter.test.ts`
- Create: `server/src/routes/streams.ts`, `server/src/routes/streams.test.ts`
- Modify: `server/src/app.ts` (mount the handler beside the disc routes), `packages/nas/src/nas-api.ts` (document the route), `server/src/hidden-formats.ts` only if its tests say a new disc route must be listed

**Interfaces:**
- Produces: `filterPackets(chunks: AsyncIterable<Uint8Array>, pids: ReadonlySet<number>): AsyncIterable<Uint8Array>`: whole 192-byte source packets of `pids`, in order, carrying a partial packet across chunk boundaries; a packet `parseSourcePacket` rejects is dropped.
- Produces: `GET /api/discs/<id>/streams/<clip>?pids=<hex,…>&from=<spn>&to=<spn>` where `<clip>` is five digits, `from` inclusive and `to` exclusive, both clamped to the clip's packet count. Answers `200` `application/octet-stream`, `Cache-Control: no-store`. `400` for more than eight PIDs, a malformed PID or span, or `to <= from`; `404` for an unknown disc or clip; `400` `{ error: 'pid' }` for a PID that the clip's CLPI program info doesn't list. A span is at most 64 MiB of source (`(to - from) * 192`), else `400`.
- Consumes: the disc source the disc routes already use for range reads (folder and ISO alike), reading `BDMV/STREAM/<clip>.m2ts` as a stream from `from * 192`.

- [ ] **Step 1:** Read `server/src/routes/discs.ts` (how `files/…` range reads find a disc's source, check the token, and stream), `server/src/levels/level-discs.ts` (`LevelDiscSource.clip`, `ClipSource`), and how the CLPI of a clip is read on the server. Note in the ledger which source interface the route will use.
- [ ] **Step 2:** Write `packet-filter.test.ts`: (a) three PIDs interleaved, chunks cut at byte 100 and 500: output is exactly the chosen PIDs' packets in order; (b) a packet with a bad sync byte is dropped; (c) an empty input yields nothing; (d) a trailing partial packet is dropped. Build packets with the helpers under `tests/helpers/` the demuxer tests use. Run it: FAIL (module missing).
- [ ] **Step 3:** Implement `filterPackets`. Run: PASS.
- [ ] **Step 4:** Write `streams.test.ts` against a fixture disc (`fixtures/synthetic/disc-pair-us`): the audio PID's span returns only that PID's packets and their count equals a direct count over the same span of the file; nine PIDs → 400; a PID not in the program → 400 `pid`; unknown clip → 404; `to <= from` → 400; a request without a token → what the disc routes answer. Run: FAIL.
- [ ] **Step 5:** Implement the route and mount it. Run both test files and `npx vitest run server/src/routes`: PASS.
- [ ] **Step 6:** Check the WebRTC route serves it with no further code: read `server/src/rtc/` for how a request path reaches the HTTP handlers; if a route list exists there, add this one and a test beside the existing ones. Ledger what was found.
- [ ] **Step 7:** Commit: `feat(server): the packets of chosen PIDs from a span of a clip`.

### Task 2: A reader of packet spans

**Files:**
- Create: `packages/engine/src/borrow/span-reader.ts`, `packages/engine/src/borrow/span-reader.test.ts`

**Interfaces:**
- Produces:
  ```ts
  /** Reads the packets of `pids` between two source packet numbers of a clip; rejects when the read fails or is aborted. */
  export type SpanFetch = (clipId: string, pids: readonly number[], fromSpn: number, toSpn: number, signal: AbortSignal) => Promise<Uint8Array>;
  export interface SpanReaderOptions {
    readonly fetch: SpanFetch;
    readonly clipId: string;
    readonly pids: readonly number[];
    /** Where reading starts and ends (exclusive). */
    readonly startSpn: number;
    readonly endSpn: number;
    /** The span boundaries to ask in, ascending source packet numbers inside the range (EP entries a few seconds apart). */
    readonly cuts: readonly number[];
  }
  export class SpanReader {
    constructor(o: SpanReaderOptions);
    /** The next span's PES packets (possibly none), or null at the end. One span is fetched ahead. */
    next(): Promise<PesPacket[] | null>;
    cancel(): void;
  }
  ```
  It feeds each answer's packets to one `PesAssembler` through `parseSourcePacket`, so a PES split across two spans is whole. After `cancel`, `next` answers null and the fetch in flight is aborted.
- Produces: `spanCuts(ep: EpMap, range: { startSpn: number; endSpn: number }, everyMs: number): number[]`, the EP entries' packet numbers at least `everyMs` apart.

- [ ] **Step 1:** Write the tests with a fake `SpanFetch` over an in-memory clip of two PIDs: every PES of the PID comes out once and in order across three spans; a PES straddling a cut is whole; `cancel` aborts the fetch in flight and ends the reader; a rejected fetch rejects `next`; `spanCuts` over a made-up EP map with `everyMs` 3000. Run: FAIL.
- [ ] **Step 2:** Implement. Run: PASS.
- [ ] **Step 3:** Commit: `feat(engine): a reader of a clip's packets by span`.

### Task 3: The offer: streams, names and times

**Files:**
- Create: `packages/engine/src/borrow/offer.ts`, `packages/engine/src/borrow/offer.test.ts`
- Modify: `packages/engine/src/protocol.ts`

**Interfaces:**
- Produces in `protocol.ts`:
  ```ts
  /** One episode of the playing playlist that another release also holds, lined up, as the page hands it to the engine. */
  export interface BorrowOffer {
    /** The episode's stretch on the playing playlist, in microseconds; the whole playlist when absent. */
    readonly startUs?: number;
    readonly endUs?: number;
    /** The other disc: where its requests go, and its manifest. `base` ends with '/', as `RemoteDiscSpec.base`. */
    readonly disc: { readonly base: string; readonly token: string; readonly manifest: DiscManifest; readonly fetchPort?: MessagePort };
    readonly playlistId: string;
    /** The other episode's stretch on its playlist, in microseconds; the whole playlist when absent. */
    readonly otherStartUs?: number;
    readonly otherEndUs?: number;
    readonly label: string;
    readonly offsetFrames: number;
    readonly fpsNum: number;
    readonly fpsDen: number;
  }
  ```
  and the command `{ type: 'setBorrowOffers'; playlistId: string; offers: readonly BorrowOffer[] }` (the playing disc's playlist the offers are for; an empty list clears them). `AudioTrack` gains `readonly borrowed?: { readonly label: string }`; a borrowed track's `index` is `BORROWED_AUDIO_BASE + n` with `export const BORROWED_AUDIO_BASE = 1000`, `n` counting across the playlist's offers in order.
- Produces in `offer.ts`:
  - `borrowedAudio(ownLanguages: readonly string[], other: Mpls, label: string): BorrowedStream[]` where `BorrowedStream = { pid: number; codingType: number; language: string; channels: ChannelsLabel; name: string; subPath: false }`: the other playlist's first play item's primary audio streams in a language `ownLanguages` lacks, in table order, named by the Global Constraints' rule. A stream on a sub-path is left out.
  - `otherTimeUs(offer, ownUs): number | null`: the time on the other playlist for a time on the playing one: `(ownUs - (startUs ?? 0)) + offsetFrames * 1e6 * fpsDen / fpsNum + (otherStartUs ?? 0)`; null outside the playing stretch, or where the result is before the other stretch's start or at or past its end (the other playlist's duration when `otherEndUs` is absent).
  - `ownTimeUs(offer, otherUs): number`: the inverse, with no range check.
- Language names come from the function the track menus already use for an ISO 639-2 code (find it from `src/ui` and move it into the engine only if it is not already importable from a package; otherwise the engine sends `language` and a `nameKind: 'dub' | 'language'` plus `ordinal`, and the page composes the name. Ledger which.)

- [ ] **Step 1:** Write `offer.test.ts`: a US table of `eng` and `jpn` against own `['jpn']` gives one stream named `[USBD] English Dub`; two `eng` streams give `English Dub` and `English 2`; a `fra` stream gives `[USBD] French`; nothing when the other adds no language. `otherTimeUs` with offset 72 at 24000/1001: own 0 → 3,003,000; own stretch 1440 s–2880 s and other stretch 100 s–1540 s map start to start plus the offset; a negative offset makes the first frames null; a time past the other's end is null; `ownTimeUs(otherTimeUs(x)) === x`. Run: FAIL.
- [ ] **Step 2:** Implement, add the protocol types. Run the tests and `npm run typecheck`: PASS.
- [ ] **Step 3:** Commit: `feat(engine): what a playlist can borrow from another release, named and timed`.

### Task 4: The pipeline's borrowed audio read

**Files:**
- Modify: `packages/engine/src/playback/pipeline.ts`, `packages/engine/src/playback/pipeline.test.ts` (or a new `pipeline-borrowed.test.ts` beside it)

**Interfaces:**
- Consumes: `SpanReader`, `spanCuts` (Task 2); `otherTimeUs`, `ownTimeUs` (Task 3).
- Produces on `PipelineConfig`:
  ```ts
  /** Audio read from another release in place of the playlist's own. */
  readonly borrowedAudio?: {
    readonly fetch: SpanFetch;
    readonly offer: BorrowOffer;
    readonly stream: { readonly pid: number; readonly codingType: number };
    /** The other playlist's play items on one time line, and its clips' information. */
    readonly timeline: Timeline;
    readonly clips: ReadonlyMap<string, Clpi>;
    /** Called once when a borrowed read fails. */
    onFailed(): void;
  };
  ```
  With it set, the run reads no audio PID from the main clip and no sub-path audio; before each main read's units are handed on, borrowed units are handed on up to that read's time plus `SUB_AUDIO_LEAD_US`, to `sinks.audio` with `ptsUs = ownTimeUs(...)`, `inRange` false before the read's start time, and the stream's `codingType`. The read starts at the other playlist's EP entry at or before `otherTimeUs(fromUs)`; where that is null it starts at the first own time that maps into the other stretch, and nothing is handed on before it. It walks the other playlist's play items in order, a `SpanReader` per item. A seek or a new `start` cancels the reader with the generation, as `this.side` is.

- [ ] **Step 1:** Read `run`, `openSubAudio`, `pumpSubAudio` and the tests that cover them, and how the existing tests build a pipeline over the fixture muxer. Ledger the test helper used.
- [ ] **Step 2:** Write the failing tests: (a) borrowed audio units arrive with own-playlist times equal to their other-disc times less the offset, and no main-clip audio arrives; (b) starting mid-episode hands on nothing earlier than the EP entry before the mapped time, with `inRange` false before the start; (c) an offer whose other episode starts later (negative mapping at the head) hands on no audio for the head and audio from the first mapped time; (d) a seek cancels the reader (the fake fetch sees its signal aborted) and the next units are from the new time; (e) a fetch that rejects calls `onFailed` once, ends the borrowed audio, and the video units keep arriving; (f) the borrowed read never runs more than the lead past the main read (count spans fetched while the main read is held).
- [ ] **Step 3:** Run them: FAIL for the missing config.
- [ ] **Step 4:** Implement `openBorrowed` and `pumpBorrowed` beside the sub-path pair, sharing what can be shared without changing the sub-path path's behaviour. Run the new tests and the whole `packages/engine/src/playback` folder: PASS.
- [ ] **Step 5:** Commit: `feat(engine): audio read from another release, paced with the main read`.

### Task 5: The player: offers, the track list, the pick

**Files:**
- Modify: `packages/engine/src/player.ts`, its tests (`player.test.ts` or the file the audio-switch tests live in), `packages/engine/src/controller/player-controller.ts` and its test, `packages/engine/src/disc/disc-spec.ts` only if a helper for the other disc's fetch belongs there
- Modify: `packages/engine/src/protocol.ts` (the notice)

**Interfaces:**
- Consumes: `BorrowOffer`, `setBorrowOffers`, `BORROWED_AUDIO_BASE`, `borrowedAudio` (Task 3); `PipelineConfig.borrowedAudio` (Task 4).
- Produces: `PlayerController.setBorrowOffers(playlistId: string, offers: readonly BorrowOffer[]): void` (transfers each offer's `fetchPort`).
- Behaviour:
  - Offers are kept for the playlist they name and dropped when another playlist starts. When they arrive for the playing playlist, the `tracks` event is sent again with the borrowed tracks after the disc's own (`borrowed: { label }`, `name`, `playable` by the same test as a disc's track).
  - `selectAudio(index >= BORROWED_AUDIO_BASE)` is a player pick: no register is written, a masked `primaryAudioChange` does not refuse it, `selectedAudio` reports the borrowed index, and playback restarts at the current time as any audio switch does. Selecting a disc track clears the pick. A register event that changes PSR1 while a borrowed pick stands leaves the pick.
  - The pick survives a seek and a video span's reopening of the same playlist; another playlist drops it.
  - The other disc's `SpanFetch` is built from the offer's `base`, `token` and `fetchPort` with the same `fetch` choice `createByteSource` makes, `GET streams/<clip>?pids=…&from=…&to=…&t=<token>`; a token refresh reaches it.
  - The other playlist's `Mpls` and its clips' `Clpi` are parsed from the offer's manifest (inlined files; a file the manifest didn't inline is fetched through the same base). A parse failure drops that offer silently.
  - Under a quality level, picking a borrowed track plays it in place of the level's audio; picking a disc track goes back through the level's own switch.
  - `onFailed`: the pick is cleared, the disc's own track plays again from the current time, and the notice `borrowed-failed` is emitted once.
- [ ] **Step 1:** Read `applyAudio`, `startAt`, `emitTracks`, the level audio path (`levelAudioOf`, `wantLevelAudio`) and how notices are declared and tested. Ledger where the pipeline config is built.
- [ ] **Step 2:** Write failing tests with the player's existing fakes: tracks event gains the borrowed track when offers arrive; picking it builds a pipeline with `borrowedAudio` and writes no PSR; a seek keeps it; a new playlist drops it; `onFailed` restores the disc's track and emits `borrowed-failed` once; a masked `primaryAudioChange` still allows the pick; under a level the pick is allowed and the level switch is not requested. Controller test: `setBorrowOffers` posts the command and transfers the port.
- [ ] **Step 3:** Run: FAIL. Implement. Run the engine's suite: PASS.
- [ ] **Step 4:** Commit: `feat(engine): borrowed audio tracks offered and picked`.

### Task 6: The app: asking, the Audio menu

**Files:**
- Create: `src/ui/nas/borrow-offers.ts`, `src/ui/nas/borrow-offers.test.ts` (pure: from an `OtherReleaseAnswer` and fetched manifests to `BorrowOffer[]` and the menu's state)
- Modify: `src/ui/PlayerScreen.tsx` (ask when a NAS disc's playlist starts), `src/ui/AudioMenu.tsx` (or where `AudioMenu` lives) and its test, `src/ui/nas/wire-compat.ts`, `src/ui/styles.css`, the notice's text where notices are worded

**Interfaces:**
- Consumes: `NasClient.otherRelease(discId, playlistId)` (exists), the client's manifest fetch for a disc key, `PlayerController.setBorrowOffers` (Task 5).
- Behaviour:
  - When a Blu-ray NAS disc's playlist starts (the `chapters` event's `playlistId`), the page asks `otherRelease`. A 404 (older NAS), an error, or no episodes: nothing is shown and nothing is asked again for that playlist.
  - For each episode `ready`, the other disc's manifest is fetched once per disc and an offer is sent. Seconds become microseconds; the WebRTC route gets a fetch port made as the playing disc's is.
  - While any episode is `pending`, the page asks again every 15 seconds while that playlist plays, and stops when none is pending or the playlist changes.
  - `AudioMenu`: borrowed tracks are listed under a group headed by the release's label, after the disc's own. While pending, the group shows `<label>: lining up with this release…` and no track; a refusal shows `<label>: not offered (<reason in words>)` once per playlist and no track. Reasons: `no-match` "the two releases don't match", `differs` "the pictures differ partway", `frame-rate` "different frame rates", `too-long` "too long to line up", `failed` "couldn't be read".
  - Local discs, disc-server discs, encodes, DVDs and HD DVDs never ask.
- [ ] **Step 1:** Read `PlayerScreen.tsx`'s NAS wiring (where the Anime Tosho search gets the disc id and playlist), `AudioMenu`, `wire-compat.ts`, and how a second fetch port is made for the WebRTC route. Ledger the hook used for "a playlist started".
- [ ] **Step 2:** Write failing tests: `borrow-offers.test.ts` (ready → offer with microseconds; pending → menu state pending with label; refused → reason text; 404 → nothing); the menu's component test (group heading, pending line, refused line, a borrowed track selects its index). Run: FAIL.
- [ ] **Step 3:** Implement. Run `npx vitest run src/ui`: PASS.
- [ ] **Step 4:** Commit: `feat: the other release's audio in the Audio menu`.

### Task 7: The whole path on the stand-in NAS, and the documents

**Files:**
- Modify: `tests/e2e/nas-server.ts` and `tests/e2e/fixtures/nas-metadata.json` (file `disc-pair-jp` and `disc-pair-us` as two editions of one made-up season, lined up before the test asks), `tests/e2e/nas.spec.ts` or a new `tests/e2e/other-release.spec.ts`, `scripts/ci-changes.sh` if the new spec reads files outside its group
- Modify: `docs/superpowers/specs/2026-12-19-other-release-tracks-design.md` (status), `CLAUDE.md` (the feature row and the NAS section's line), `docs/nas.md` (a short statement of what the Audio menu offers), `CHANGELOG.md`, `docs/known-issues.md` (what stage 2 leaves open)

- [ ] **Step 1:** Read how the stand-in files discs under titles and editions, and what `disc-pair-jp`/`disc-pair-us` hold (`scripts/` builder header: streams, lengths, the known offset). If the US disc has no audio stream in a language the JP one lacks, extend its builder, regenerate with `npm run fixture:synthetic`, and commit the output.
- [ ] **Step 2:** Write the E2E test (Chromium and WebKit; skipped where H.264 can't decode): open the JP disc's episode from the NAS, wait for the Audio menu to list `[USBD] English Dub`, pick it, and assert from telemetry that audio is playing, that the selected audio is the borrowed index, and that A/V sync stays inside the usual bounds for five seconds; seek and assert again; pick the disc's own track and assert it plays. A second test over the WebRTC route if the existing spec has a pattern for it.
- [ ] **Step 3:** Run it: FAIL only where a piece is missing; fix forward in the owning task's files. Then run `npx playwright test tests/e2e/nas.spec.ts` whole.
- [ ] **Step 4:** Update the documents. Run `npm run typecheck`, `npm run devsite:model`, `npm test`, `npm run build`, `npm run licence-check`.
- [ ] **Step 5:** Commit: `test(e2e): a borrowed dub over the stand-in NAS; docs`.

## Checked by the owner, after a NAS deploy

By ear on a real pair: the dub is on the lips at the start, after a seek, and at the end of an episode; the A/V sync telemetry stays inside its bounds.
