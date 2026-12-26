# Seikō on Apple TV, playback controls: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A viewer can skip, scan, scrub, change chapter, sound, subtitles and quality, and reach both disc menus, with the
Siri Remote alone, while a disc's own menus keep working as they do.

**Architecture:** Swift reports what the remote did and draws; the script in `tvos/js/` decides what it means and alone
commands the player. Rules still inside the site's React components move into pure model files first, and the script
uses those. A new `Transport` (one per playing disc) holds what is up, the held key, the scrub and the seek on its way;
two pure files turn the player's snapshot into the bar and the panel.

**Tech Stack:** TypeScript (strict) and Vitest; React for the site's components; Swift / SwiftUI and UIKit on tvOS 17+,
`xcodegen`, XCTest and XCUITest in the tvOS simulator.

**Spec:** `docs/superpowers/specs/2026-12-26-apple-tv-playback-controls-design.md`. Read it first, with its section 12;
this plan argues from it. The app as it stands: `tvos/README.md`.

## Global Constraints

- No player or library rule is written in Swift. A rule the site has is imported from `src/ui/…` or a package, never
  written a second time in `tvos/js`. `tvos/js` never imports a `.tsx`.
- Packages never import React or `src/`.
- New files start with `SPDX-License-Identifier: LGPL-3.0-or-later` (`//`). Every export has a doc comment, and no
  comment names planning history (task, ruling or milestone numbers).
- The repo is public: made-up names only (Starfall Wanderer, Lantern Road, Harbor Bell) in code, tests, pictures and
  commit messages.
- "Seikō" in text a person reads on screen, "Seikou" in identifiers, comments, paths and logs.
- No token, address or pairing code in logs or in the new view states.
- Nothing is installed on a device, and `devicectl` is never run. One simulator: "Apple TV 4K (4th generation) (at 1080p)".
- `sim-e2e.ts` shares its ports with the NAS E2E: one run of either at a time, across checkouts. It removes the app and
  its pairing from that simulator.
- Commit by file name. Never `git add -A`, never `git stash`, never push. End each message with the two attribution
  lines the session gives.
- After a change under `packages/*/src`: `npm run devsite:model`. After a change to `tvos/js/view-state.ts` or to what a
  screen's state holds: `npm run tvos:states`, committing what it writes under `tvos/app/`.
- Values: a hold is 0.5 s; a skip 10 s; a scan is sent again every 2 s; the bar hides after 5 s; a marker left alone goes
  after 5 s; `scrub` is sent at most ten times a second; focus lifts by 1.03. No colour is added.

## Commands

The steps name these by the word in bold.

- **types**: `npx tsc -b`; no output.
- **tv**: `npx vitest run --project tvos`; every test passes. For one file: `npx vitest run <file>`.
- **site**: `npx vitest run src/ui tests/documentation.test.ts`; every test passes.
- **page** `<specs>`: stop a stale preview on :4173, `npm run build`, then `npx playwright test <specs> --project=chromium`;
  every test passes.
- **xcode**: `sh tvos/build-js.sh && (cd tvos/app && xcodegen generate)`, needed after Swift files are added.
- **swift** `[<class>]`: `xcodebuild test -project tvos/app/Seikou.xcodeproj -scheme Seikou -destination 'platform=tvOS Simulator,name=Apple TV 4K (4th generation) (at 1080p)' -parallel-testing-enabled NO [-only-testing:SeikouTests/<class>]`; `** TEST SUCCEEDED **`.
  With `TEST_RUNNER_SNAPSHOT_RECORD=1` in front it records the pictures; look at each new one, then run again without it.
- **remote** `[<class>[/<test>]]`: the same with `-scheme SeikouRemoteTests` and `-only-testing:SeikouRemoteTests/…`. Without
  `TEST_RUNNER_NAS` the tests that need the script running are skipped; that is expected until Task 21.

## Review Focus

Most likely first. Each is pinned by a test in the task named.

1. **Many quick presses of Right, on a slow NAS.** The bar shows the sum at once, at most one seek is on its way, and only
   the newest target follows it. (Task 13)
2. **A key pressed over the film and let go over a disc menu that came up meanwhile, or the reverse.** It acts once, where
   its press began; the disc never gets the leftover. (Tasks 12, 14)
3. **A scan whose release never arrives, or arrives late:** the app leaves the screen mid-hold, the system cancels the
   press, a menu opens, or the command is still settling. The film never runs on at speed. (Tasks 14, 18)
4. **The bar, panel or question outliving what it was for:** a menu comes up, the playlist changes under a scrub, the
   film ends with the question up. Nothing stays over a disc menu, no old marker seeks in a new playlist, and the
   focus is never on nothing. (Tasks 12, 13, 15, 19, 20)
5. **A disc's mask changing between showing a control and using it:** a chapter row, a second queued skip, a committed
   scrub. The mask is asked again at the moment of sending. (Tasks 13, 16)

## File map

```
src/ui/chapter-actions.ts           + chapterAt, chapterName                                    (Task 1)
src/ui/audio-choices.ts             the sound rows                                               (Task 2)
src/ui/subtitle-choices.ts          the subtitle rows                                            (Task 3)
src/ui/nas/level-model.ts           + the quality rows                                           (Task 4)
src/ui/transport-model.ts           play, pop-up and speed rules; the seek hold                  (Tasks 5, 6)
packages/engine/src/                pause(system); TextST listed as not playable without FreeType (Tasks 7, 8)
tvos/js/view-state.ts               bar, panel, ask, the new actions                             (Task 9)
tvos/js/player-panel.ts             snapshot -> PlayerPanel, pure                                (Task 10)
tvos/js/player-bar.ts               snapshot + TransportView -> PlayerBar, pure                  (Task 11)
tvos/js/transport.ts                what is up, keys, skips, scrub, scan, Back                   (Tasks 12-14)
tvos/js/playback.ts                 owns a Transport; title, choices, quality                    (Tasks 15, 16)
tvos/app/Sources/Player/Remote.swift, RemoteReader.swift   presses, holds, swipes               (Tasks 9, 18)
tvos/app/Sources/Views/PlayerBarView.swift, PlayerPanelView.swift, PlayerAskView.swift          (Tasks 19, 20)
```

---

## Part A: rules out of the site's components

In each task the component keeps its markup, test ids and behaviour. Its existing tests are not edited, except an import
path where a function moved.

### Task 1: chapters

**Files:** Modify `src/ui/chapter-actions.ts`, `src/ui/EncodeMenus.tsx`. Test: `src/ui/chapter-actions.test.ts`; import path
in `src/ui/EncodeMenus.test.tsx` if it names `chapterAt`.

**Interfaces — produces:**

```ts
/** The index in `chapters` of the one playing at `timeUs`; -1 before the first. */
export function chapterAt(chapters: readonly { readonly startUs: number }[], timeUs: number): number;
/** A chapter's own name, or "Chapter N". */
export function chapterName(c: { readonly index: number; readonly name?: string }): string;
```

- [ ] **Step 1: Failing tests.** `chapterAt` with starts 0, 10e6, 20e6: `-1` for an empty list, `0` at 9.9e6, `1` at 10e6, `2` at 99e6. `chapterName({ index: 3 })` is `'Chapter 4'`; a name of spaces counts as none; `' Opening '` gives `'Opening'`. `chapterLabel({ index: 3, startUs: 725e6 })` is still `'Chapter 4 · 12:05'`.
- [ ] **Step 2:** `npx vitest run src/ui/chapter-actions.test.ts`. Expected: FAIL, not exported.
- [ ] **Step 3:** Move `chapterAt` from `EncodeMenus.tsx`; `chapterAction` uses it in place of its own loop; `chapterLabel` joins `chapterName` and `formatTime`.
- [ ] **Step 4:** **types**, **site**, **page** `tests/e2e/encodes.spec.ts`. Expected: pass.
- [ ] **Step 5:** Commit `refactor(ui): which chapter plays, and its name, outside the menu`.

### Task 2: sound rows

**Files:** Create `src/ui/audio-choices.ts`, `src/ui/audio-choices.test.ts`. Modify `src/ui/AudioMenu.tsx`.

**Interfaces — produces:**

```ts
export interface AudioChoice {
  /** The disc's stream number, or at a level the original's: what a pick is made with. */
  readonly track: number;
  readonly label: string;
  readonly checked: boolean;
  readonly playable: boolean;
  /** Why it can't be played; undefined when it can. */
  readonly why: string | undefined;
  /** How the playing track is decoded, where that is worth a mark. */
  readonly mark: 'lossless' | 'core' | null;
}
export function audioChoices(tracks: readonly AudioTrack[], selected: number | null, decoding: PlayerSnapshot['audioDecoding']): readonly AudioChoice[];
export function levelAudioChoices(tracks: readonly OriginalAudioTrack[], current: number): readonly AudioChoice[];
```

`OriginalAudioTrack` is a type-only import from `./nas/level-session`. The "more than one track" guard stays in the component.

- [ ] **Step 1: Failing tests.** An unplayable track gives `playable: false`, `why: "<codec> isn't supported"`; labels equal `trackLabel`; the mark is only on the selected track: `core` for `part: 'core'`, `lossless` for `part: 'full'` with a description that includes "lossless", `null` for DTS-HD High Resolution (`full` without that word) and for `plain`. `levelAudioChoices` gives each track's own `label`, `checked` for `current`, all playable, no mark.
- [ ] **Step 2:** `npx vitest run src/ui/audio-choices.test.ts`. Expected: FAIL, no module.
- [ ] **Step 3:** Move the rules, `decodingMark` included; the component maps the rows.
- [ ] **Step 4:** **types**, **site**, **page** `tests/e2e/audio.spec.ts`. Expected: pass.
- [ ] **Step 5:** Commit `refactor(ui): the audio menu's rows in a model file`.

### Task 3: subtitle rows

**Files:** Create `src/ui/subtitle-choices.ts`, `src/ui/subtitle-choices.test.ts`. Modify `src/ui/SubtitleMenu.tsx`.

**Interfaces — produces:**

```ts
export interface SubtitleChoiceRow {
  /** Null for Off. */
  readonly track: number | null;
  readonly label: string;
  readonly checked: boolean;
  /** The disc masks this change here. */
  readonly masked: boolean;
  /** False for a track of a kind the player can't draw. */
  readonly playable: boolean;
}
export const UNPLAYABLE_SUBTITLE = "Seikō can't show this kind of subtitle yet";
/** Whether the disc masks turning its subtitles off; it also covers a change to added text. */
export function offMasked(subtitles: PlayerSnapshot['subtitles'], isMasked: (op: UoOp) => boolean): boolean;
/** Off, then each of the disc's own tracks. */
export function subtitleChoices(subtitles: PlayerSnapshot['subtitles'], isMasked: (op: UoOp) => boolean): readonly SubtitleChoiceRow[];
```

- [ ] **Step 1: Failing tests.** `null` gives one row, Off, checked. With track 1 on and `pgChange` masked: track 1 unmasked, track 2 masked, Off unmasked. With `pgEnableDisable` masked and track 1 on: Off masked. With `pgEnableDisable` masked and Off chosen: nothing masked (the site's rule today). `playable: false` passes through. With `'text'` selected no row is checked.
- [ ] **Step 2:** `npx vitest run src/ui/subtitle-choices.test.ts`. Expected: FAIL, no module.
- [ ] **Step 3:** Move the rules; the text rows of the component call `offMasked`.
- [ ] **Step 4:** **types**, **site**, **page** `tests/e2e/subtitles.spec.ts tests/e2e/textst.spec.ts`. Expected: pass.
- [ ] **Step 5:** Commit `refactor(ui): the subtitle menu's rows in a model file`.

### Task 4: quality rows

**Files:** Modify `src/ui/nas/level-model.ts`, `src/ui/QualityMenu.tsx`. Move the tests of `src/ui/QualityMenu.test.ts` for the
moved functions to `src/ui/nas/level-model.test.ts`.

**Interfaces — produces**, in `level-model.ts` (`LevelState` as a type-only import, since `level-session.ts` imports this file):

```ts
export function levelItemLabel(l: LevelInfo): string;
export interface LevelMenuItem { readonly level: LevelId; readonly label: string; readonly checked: boolean; readonly disabled: boolean; readonly title: string | undefined }
/** Every level, whatever can be had. */
export function levelMenuItems(state: LevelState): readonly LevelMenuItem[];
/** Whether there is a choice: two or more levels available. */
export function levelsToChoose(state: LevelState): boolean;
```

- [ ] **Step 1: Failing tests.** The old assertions on rows and labels under the new import; with one level available `levelMenuItems` still lists all and `levelsToChoose` is `false`; with two it is `true`.
- [ ] **Step 2:** `npx vitest run src/ui/nas/level-model.test.ts`. Expected: FAIL, not exported.
- [ ] **Step 3:** Move them; the component shows itself when `levelsToChoose`.
- [ ] **Step 4:** **types**, **site**, **page** `tests/e2e/nas.spec.ts` (one checkout's NAS E2E at a time). Expected: pass.
- [ ] **Step 5:** Commit `refactor(nas): the quality menu's rows beside the level rules`.

### Task 5: play, pop-up and speed

**Files:** Create `src/ui/transport-model.ts`, `src/ui/transport-model.test.ts`. Modify `src/ui/ControlBar.tsx`,
`src/ui/SubtitleMenu.tsx` (its own copy of the masked words).

**Interfaces — produces:**

```ts
export const MASKED_TEXT = "The disc doesn't allow this here";
type Transporting = Pick<PlayerSnapshot, 'engineState' | 'stillHeld' | 'scanRate'>;
/** Whether the film runs at its own speed, as the Play button shows it. */
export function isPlaying(s: Transporting): boolean;
/** The disc operation a press of Play/Pause needs now; null for none. */
export function playOperation(s: Transporting): UoOp | null;
export function popupOperation(s: Pick<PlayerSnapshot, 'menuActive' | 'popupAvailable'>): UoOp;
/** A rate other than normal, in words: `×8`, or `×1/4` in slow motion; null at no such rate (`scanRate` 0). */
export function speed(scanRate: number): { readonly forward: boolean; readonly slow: boolean; readonly rate: string } | null;
```

- [ ] **Step 1: Failing tests.** `playOperation`: `null` while scanning, `pauseOn` playing or buffering, `pauseOff` paused, `stillOff` for a held still that isn't paused, `null` idle. `isPlaying` is false in slow motion and in a still. `popupOperation` is `popupOff` only with both true. `speed(8)`, `speed(-2)`, `speed(0.25)`, `speed(0)` give `×8` forward, `×2` backward, `×1/4` slow, `null`.
- [ ] **Step 2:** `npx vitest run src/ui/transport-model.test.ts`. Expected: FAIL, no module.
- [ ] **Step 3:** Move the rules; `ControlBar` puts its own `▶`, `⏩` or `⏪` before `rate`.
- [ ] **Step 4:** **types**, **site**, **page** `tests/e2e/playback.spec.ts tests/e2e/menus.spec.ts`. Expected: pass.
- [ ] **Step 5:** Commit `refactor(ui): what Play, Pop-up and the speed say, in a model file`.

### Task 6: the seek that holds its marker

**Files:** Modify `src/ui/transport-model.ts` and its test, `src/ui/ControlBar.tsx` (`SeekBar`).

**Interfaces — produces:**

```ts
export const SEEK_SETTLE_MS = 3000;
export const SEEK_REACHED_US = 1_000_000;
/** Whether a seek to `targetUs`, committed `sinceMs` ago, no longer holds the marker: the player is there, or took too long. */
export function seekSettled(targetUs: number, timeUs: number, sinceMs: number): boolean;
```

- [ ] **Step 1: Failing tests.** `(60e6, 59.5e6, 0)` true; `(60e6, 59e6, 0)` false (exactly 1 s is not there yet, as now); `(60e6, 10e6, 2999)` false; `(60e6, 10e6, 3000)` true. In `ControlBar.test.tsx`, before the change, one component test that passes now and must keep passing: after a change to 60 s the thumb stays at 60 s while `timeUs` is 10 s, and follows the time after 3 s (fake timers).
- [ ] **Step 2:** `npx vitest run src/ui/transport-model.test.ts src/ui/ControlBar.test.tsx`. Expected: the four `seekSettled` cases FAIL, the component test passes.
- [ ] **Step 3:** `SeekBar` uses the function and constants; its timer restarts on each time report as it does now, so the page behaves the same.
- [ ] **Step 4:** **types**, **site**, **page** `tests/e2e/playback.spec.ts tests/e2e/audio.spec.ts`. Expected: pass.
- [ ] **Step 5:** Commit `refactor(ui): when a seek has arrived, in a model file`.

---

## Part B: the engine's two small additions, and the contract

### Task 7: a pause the program does not hear

**Files:** Modify `packages/engine/src/controller/player-controller.ts` (`pause`, line 1194) and its test.

**Interfaces — produces:** `pause(system = false): void`. The command carries `system: true` only when asked, so
`{ type: 'pause' }` stays exactly what it is. The doc comment says what `system` means: a pause of the host's own, which a
disc's program is not told of as its Pause key.

- [ ] **Step 1: Failing test:** `controller.pause(true)` posts `{ type: 'pause', system: true }`; `controller.pause()` posts exactly `{ type: 'pause' }`.
- [ ] **Step 2:** `npx vitest run packages/engine/src/controller/player-controller.test.ts`. Expected: FAIL on the first.
- [ ] **Step 3:** Implement. **Step 4:** `npm run devsite:model`; **types**; `npx vitest run packages/engine tests/examples.test.ts tests/public-api.test.ts tests/documentation.test.ts tests/devsite-model.test.ts`. Expected: pass.
- [ ] **Step 5:** Commit `feat(engine): a pause of the host's own from the controller`.

### Task 8: text subtitles listed as not playable where nothing draws them

The app gives the engine no `loadFreeType` (`tvos/js/engine-host.ts`), without which TextST throws "No FreeType for text
subtitles". So the television does not draw TextST, and the script cannot tell those tracks from PG. The engine can.

**Files:** Modify `packages/engine/src/nav/subtitles.ts` (`PgStreamControl.tracks`), `packages/engine/src/player.ts`
(`discPgTracks`), `packages/engine/src/protocol.ts` (the comment of `PgTrack.playable`). Test:
`packages/engine/src/player.test.ts`, `tvos/js/playback.test.ts`.

**Interfaces — produces:** a `PgTrack` of a TextST stream has `playable: false` when `PlayerDeps.loadFreeType` is absent, and
no `playable` key otherwise. `selectSubtitle` already refuses such a track. What a playlist starts with is not changed.

- [ ] **Step 1: Failing tests.** In `player.test.ts`, on `disc-textst`: without `loadFreeType`, tracks 1 and 2 (PG) have no `playable` and tracks 3 to 6 are `playable: false`; with it, none has the key. In `playback.test.ts`, the same split in `snapshot().subtitles.pg` of the default disc.
- [ ] **Step 2:** `npx vitest run packages/engine/src/player.test.ts tvos/js/playback.test.ts`. Expected: the new cases FAIL.
- [ ] **Step 3:** Implement. **Step 4:** `npm run devsite:model`; **types**; `npx vitest run packages/engine tests/vm-trace tests/textst tests/devsite-model.test.ts`; **tv**. Expected: pass (the libbluray comparisons do not read the flag).
- [ ] **Step 5:** Commit `feat(engine): text subtitles are listed as not playable where the host cannot draw them`.

### Task 9: the contract

**Files:** Modify `tvos/js/view-state.ts`, `tvos/js/fixtures/view-states.ts`, `tvos/js/view-state.test.ts`, `tvos/js/playback.ts`,
`tvos/js/fixtures/player-states.ts`, `tvos/js/playback.test.ts`, `tvos/js/app.test.ts`, `tvos/js/screens/library.test.ts`,
`tvos/app/Sources/Player/Remote.swift`, `tvos/app/Sources/Views/PlayerView.swift` (`PlayingState`), `tvos/app/Tests/ContractTests.swift`,
`tvos/app/Tests/PlayerTests.swift`, `tvos/app/RemoteTests/PlayerRemoteTests.swift`; generated: `tvos/app/Sources/Generated/ViewState.swift`
and the JSON files beside the tests.

**Interfaces — produces:** `PlayerBar`, `PlayerPanel`, `PanelRow`, `PlayerAsk`, `PanelTab` and the actions exactly as in the spec's
section 5.3, exported from `view-state.ts`; `playing` gains `bar`, `panel`, `ask`. One addition to the spec's shape:

```ts
/** What the marker under the thumb stands on, and where, for a marker the arrows moved. */
readonly scrub: { readonly timeUs: number; readonly time: string; readonly chapter: string | null } | null;
```

`Playback.key(k: RemoteKey, phase: KeyPhase = 'down')`, with `type KeyPhase = Extract<Action, { do: 'key' }>['phase']` exported from
`playback.ts`. In this task `held` and `up` do nothing, `down` does what a key did before, and the three new properties are null.

- [ ] **Step 1: Failing tests.** `sampleStates` gets a `playing` with a full bar (six buttons, a scrub, a scan), a panel (four tabs, one with `empty`, one row masked) and a question; `bareStates` one with all three null; `sampleActions` one of each new action. `view-state.test.ts` round-trips them.
- [ ] **Step 2:** **types**. Expected: errors on the new names. **Step 3:** Write the types; set the three to null in `Playback.state`; pass `a.phase` on in the screen's `act`; update the exact `toEqual` of "begins where it is told to" and the `key` actions of the app and library tests.
- [ ] **Step 4:** `npm run tvos:states`; **types**; **tv**. Expected: pass, the generator's `--check` included.
- [ ] **Step 5: Swift.** `PlayingState` gains `bar`, `panel`, `ask`. `PlayerController` sends `.key(…, phase: .down)` in `pressesBegan` and `.up` in `pressesEnded`, for a button whose `.down` it sent; a swipe sends both. Menu stays `.back` as it goes down. `ContractTests` lists every new action and `testEveryButtonOfTheRemoteIsTheScripts` and `testEveryButtonReachesThePlayer` expect down then up for each key but Menu.
- [ ] **Step 6:** **xcode**, **swift**, **remote** `PlayerRemoteTests/testEveryButtonReachesThePlayer`. Expected: pass.
- [ ] **Step 7:** Commit `feat(tvos): the contract for the player's bar, panel and question, and a key's press and release`.

---

## Part C: the script

### Task 10: what the panel lists

**Files:** Create `tvos/js/player-panel.ts`, `tvos/js/player-panel.test.ts`. Modify `tvos/js/screens/preflight.ts`, `tvos/js/playable.ts`.

**Interfaces — consumes** Tasks 1 to 5, 9. **Produces:**

```ts
// playable.ts, moved from preflight.ts and now given the coding, so that both callers have it
export function pictureless(coding: PreflightView['wasmCoding'], level: LevelId): boolean;
// player-panel.ts
export interface PanelInputs {
  readonly s: PlayerSnapshot;
  readonly view: { readonly tab: PanelTab; readonly inList: boolean };
  readonly levels: LevelState | null;
  /** The original disc's tracks of this playlist, at a level. */
  readonly originalAudio: readonly OriginalAudioTrack[];
  readonly wasmCoding: PreflightView['wasmCoding'];
}
export function playerPanel(i: PanelInputs): PlayerPanel;
```

Tabs, always in this order: Chapters, Sound, Subtitles, Quality. Each has one group with `heading: null`; an empty tab has
no groups and its words in `empty`: "No chapters here.", "No sound tracks here.". The mask is `s.uoMask`.
`detail` is, in this order: `MASKED_TEXT` when masked, why it can't be played, then a chapter's `formatTime` or a track's mark.
Row actions are `chapter`, `sound`, `subtitle` and `level`; keys are the action's name and value (`sound:2`, `subtitle:off`).

- [ ] **Step 1: Failing tests**, on a snapshot built from `INITIAL_SNAPSHOT`:
  - three chapters at 12:41: rows "Chapter 1"… with their times, the right one `shown`; with `timeSearch` masked every row is `available: false` with `MASKED_TEXT`;
  - no chapters, no sound: the two `empty` texts; `subtitles: null` gives Off alone, `shown`;
  - one sound track is still a row, `shown`; a playing core has detail `core`; `primaryAudioChange` masked dims every row;
  - at `h264-1080` the sound rows are `originalAudio`, `shown` for `levels.at.audio`;
  - an unplayable subtitle has `UNPLAYABLE_SUBTITLE`; `pgChange` masked dims the other tracks and not Off;
  - quality: "1080p · 10 Mbps"; a level with reason `unplayable`, and Original with `wasmCoding: 'mpeg2'`, both `available: false` with `NOT_PLAYABLE_TEXT`; another reason reads as `REASON_COPY` has it.
- [ ] **Step 2:** `npx vitest run tvos/js/player-panel.test.ts`. Expected: FAIL, no module.
- [ ] **Step 3:** Implement; the sheet calls the moved `pictureless(view.wasmCoding, level)`. **Step 4:** **types**, **tv**. Expected: pass.
- [ ] **Step 5:** Commit `feat(tvos): what the player's panel lists`.

### Task 11: what the bar says

**Files:** Create `tvos/js/player-bar.ts`, `tvos/js/player-bar.test.ts`.

**Interfaces — consumes** Tasks 1, 5, 9. **Produces:**

```ts
/** What the viewer has up, and what the player was told and has not done yet. */
export interface TransportView {
  readonly bar: boolean;
  readonly panel: { readonly tab: PanelTab; readonly inList: boolean } | null;
  readonly ask: boolean;
  /** Where the marker under the thumb stands; null with no scrub. */
  readonly markUs: number | null;
  /** Where a seek on its way goes; the bar shows it until the player is there. */
  readonly aimUs: number | null;
  /** A key that acts on the film is down. */
  readonly pressed: boolean;
}
export function playerBar(i: { readonly s: PlayerSnapshot; readonly view: TransportView; readonly paused: boolean; readonly title: PlayerTitle }): PlayerBar;
```

- [ ] **Step 1: Failing tests.**
  - `timeUs` is whole seconds: 61.9e6 gives `61e6` and `'1:01'`; with `aimUs: 90e6` it is `90e6`.
  - `buttons` labels are `['Chapters', 'Sound', 'Subtitles', 'Quality']` with no menus; `'Pop-up menu'` is first with `popupAvailable`, and with `bdjActive` whatever `popupAvailable` says; `'Top menu'` is last with `indexTitles.hasTopMenu`. `popupOn` or `menuCall` masked makes that button `available: false`. The four middle ones send `{ do: 'panel', tab }`.
  - `canSeek` is false with `timeSearch` masked. `chapter` is null without chapters; `back` and `forward` follow `skipBackToPreviousPoint` and `skipToNextPoint`; `forward` is also false in the last chapter.
  - `scrub` at `markUs: 725e6` is `{ timeUs: 725e6, time: '12:05', chapter: 'Chapter 4' }`. `scan` for `scanRate: -8` is `{ forward: false, rate: '×8' }`.
  - `mayHide` is true while playing with nothing else, and false paused, buffering, scanning, scrubbing, with the panel or the question up, or with a key down.
- [ ] **Step 2:** `npx vitest run tvos/js/player-bar.test.ts`. Expected: FAIL. **Step 3:** Implement; `mayHide` goes through `controlsMayIdle`.
- [ ] **Step 4:** **types**, **tv**. **Step 5:** Commit `feat(tvos): what the player's bar says`.

### Task 12: what is up, whose key it is, and Back

**Files:** Create `tvos/js/transport.ts`, `tvos/js/transport.test.ts`.

**Interfaces — consumes** Tasks 5, 7, 9, 11. **Produces:**

```ts
export interface TransportDeps {
  readonly controller: Pick<PlayerController, 'getSnapshot' | 'play' | 'pause' | 'seek' | 'fastForward' | 'rewind' | 'nextChapter' | 'prevChapter' | 'menuKey' | 'menuCall' | 'isMasked' | 'allow'>;
  readonly engine: Pick<NativeEngine, 'held' | 'hold' | 'release' | 'drawHeld'>;
  readonly host: Pick<Host, 'now' | 'setTimer' | 'clearTimer'>;
  /** Resolves once every command sent so far was carried out. */
  readonly settled: () => Promise<void>;
  /** Something played or a menu was up since the disc opened. */
  readonly begun: () => boolean;
  /** Something the view shows has changed. */
  readonly changed: () => void;
  readonly say: (message: string) => void;
  /** Takes away what was said: a refused pause is a pause here. */
  readonly hush: () => void;
  readonly stop: () => void;
}
export type TransportAction = Extract<Action, { do: 'scrub' | 'seek' | 'endScrub' | 'skipChapter' | 'chapter' | 'panel' | 'popup' | 'topMenu' | 'hideControls' | 'stop' | 'keepPlaying' }>;
export class Transport {
  constructor(deps: TransportDeps);
  get view(): TransportView;
  key(key: ActionKey, phase: KeyPhase): void;      // ActionKey: Extract<Action, { do: 'key' }>['key']
  back(): void;
  act(a: TransportAction): void;
  /** Runs a command that moves the film or reads it again, ending the app's hold first. */
  withTime(command: () => void): void;
  /** Each snapshot. */
  observe(s: PlayerSnapshot): void;
  /** The app has left the screen. */
  away(): void;
  dispose(): void;                                 // clears every timer; nothing is sent or said afterwards
}
```

`Transport` takes over `popupAsked`, `playPause` and the key handling now in `Playback`; `Playback` keeps its own until Task 15.
It names no screen. This task covers everything but skips, scrubs (Task 13) and scans (Task 14); those actions do nothing yet.

Decisions the spec leaves to code:
- A press is remembered from `down` to `up` with what it began: the disc's menu, or the player. `held` and `up` of a press
  that began in a menu do nothing. Those of a press that began over the film do nothing once a menu, the panel or the
  question is up. A second `down` of the same key replaces the first; an `up` or `held` with no `down` does nothing.
- With the question up, only Play/Pause, Back and its own two actions do anything. With the panel up, arrows and Select from
  the picture do nothing.
- `withTime`: when held, it sends `pause(true)` first, unless the player is paused or `pauseOn` is masked (the engine would
  only say so), then `release()`, then the command, in one turn; the engine's queue keeps the order.
- `say` for a hold of Select on an HDMV disc with no pop-up now: "There is no pop-up menu here."

- [ ] **Step 1: Failing tests**, on a fake controller that records calls and whose snapshot the test sets:

```ts
it('shows the bar on a tap of Select, and pauses on the next')            // calls: [] then ['pause']; view.bar true after `up`, not after `down`
it('opens the pop-up on a held Select, once')                             // down, held, up -> ["menuKey popup"], bar false
it('says there is no pop-up on an HDMV disc without one')                 // nothing sent
it('always sends the pop-up key under BD-J')
it('opens the panel at Chapters, on the tabs, with Down; from a button, in the list')
it('gives a menu its arrows and Select as they go down, once, whatever the phases say')
it('keeps the arrows from a BD-J program that has drawn nothing')         // bdjActive, !bdjMenuVisible: Up shows the bar, no menuKey
it('gives the release of a key to nobody when a menu came up under it')   // select down, menuActive, select up -> no call, bar false
it('closes the bar and the panel when a menu comes up, and keeps them over a new playlist')
it('closes one thing at a time: the panel, the bar, a pop-up the viewer opened, then asks')
it('asks every time, and in a menu that is not a pop-up; Back again or Keep playing takes the question away')
it('leaves at once while nothing has begun')                              // begun false: stop called, ask never true; no other key does anything
it('releases a still with Play/Pause and with Select on the timeline')    // stillHeld -> ['play'], never 'pause'; with a menu up, today's pause
it('holds a disc that refuses to pause, and plays on from the hold')
it('asks for a real pause before a command under a hold')                 // held: ['pause system', 'release', 'command']; masked pauseOn: ['release', 'command']
it('hides only when it may: not paused, not with the panel up')           // act({do:'hideControls'})
it('closes the bar for either menu button; a masked one says so')         // popup -> menuKey popup; topMenu -> menuCall
it('does nothing after dispose')
```

- [ ] **Step 2:** `npx vitest run tvos/js/transport.test.ts`. Expected: FAIL, no module. **Step 3:** Implement as a table by what is up (spec 6.2).
- [ ] **Step 4:** **types**, **tv**. Expected: pass. **Step 5:** Commit `feat(tvos): what the remote's keys mean while something plays`.

### Task 13: skipping, scrubbing and chapters

**Files:** Modify `tvos/js/transport.ts` and its test.

**Interfaces — produces:** `view.aimUs` and `view.markUs` carry what they say; `export const SKIP_US = 10_000_000`,
`export const MARK_MS = 5000`. Skip, commit and chapter share one path: the newest target waits until `settled` answers for the
seek before it. Each target asks `allow('timeSearch')` when it is sent, not only when it was pressed; refused, the aim is
dropped. A target is held between 0 and `durationUs`. The aim ends by `seekSettled`, by a new playlist, or on dispose.

- [ ] **Step 1: Failing tests** (`settled` answered by hand):

```ts
it('skips ten seconds on release, from where the film is')                // time 60e6: Right -> seek 70e6; Left -> seek 50e6; bar up
it('adds up quick presses with one seek on its way')                      // five Rights: view.aimUs 110e6, sent [70e6]; settle -> sent [70e6, 110e6]; settle -> no more
it('goes on after a seek that fails or never arrives')                    // time stays: after 3 s aimUs is null and Right counts from the time
it('drops a waiting skip the disc has masked meanwhile')                  // mask set before settle: sent stays [70e6], aimUs null, allow asked
it('stays between the start and the end')                                 // 3e6 Left -> 0; near the end -> durationUs
it('says a masked skip, with the bar up and nothing sent')
it('moves a marker and nothing else while scrubbing')                     // act scrub 300e6: markUs 300e6, no seek, bar up
it('commits once on Select, or with seek; Play/Pause commits, and plays a paused film')   // no pause for a playing film
it('moves the marker by ten seconds with Left and Right')
it('gives the marker up on Back, on endScrub, and 5 s after the last touch')              // the film was never sought; a scrub restarts the 5 s
it('gives the marker and the aim up when another playlist plays')
it('goes to a chapter from the list and closes the panel and the bar')    // act chapter 2 -> seek to its start; an index that is gone does nothing
it('skips a chapter from its line under its own masks')                   // skipChapter forward -> allow skipToNextPoint, nextChapter
it('keeps a paused film paused, and ends a hold first')
```

- [ ] **Step 2:** Run the file. Expected: the new cases FAIL. **Step 3:** Implement. **Step 4:** **types**, **tv**.
- [ ] **Step 5:** Commit `feat(tvos): skipping, scrubbing and chapters`.

### Task 14: scanning

**Files:** Modify `tvos/js/transport.ts` and its test.

**Interfaces — produces:** `export const SCAN_STEP_MS = 2000`. `held` of Left or Right begins a scan (bar up) under
`backwardPlay`/`forwardPlay`; before the first command the script notes whether the film was playing, after `withTime` where that applies.
At the end, once `settled`, and only if `scanRate` is not 0, it sends `play()` when the film was playing, else `pause(true)`, which the engine
takes as the scan's end.

- [ ] **Step 1: Failing tests:**

```ts
it('scans while the key is held, faster every two seconds')               // held at 0 s, 2 s, 4 s -> 3 fastForward; none after up
it('plays on after a scan from playing, and pauses after one from paused')
it('sends nothing more when the scan never began')                        // scanRate stays 0 (Java took it, or refused): one fastForward, no play, no pause
it('does nothing more once the scan reached the end, until the key is pressed again')
it('ends a scan let go before its command was carried out')               // up before settle: play is sent after settle, no second fastForward
it('ends the scan when a menu comes up, and gives the menu nothing on release')
it('ends the scan when the app leaves the screen; a late release does nothing')     // away(): pause(true)
it('ends the scan when its key goes down again without a release')
it('does not skip on release after a hold, and does not scan in a still')
it('says a masked scan and sends nothing')
```

- [ ] **Step 2:** Run the file. Expected: FAIL. **Step 3:** Implement. **Step 4:** **types**, **tv**.
- [ ] **Step 5:** Commit `feat(tvos): scanning while an arrow is held`.

### Task 15: `Playback` on `Transport`

**Files:** Modify `tvos/js/playback.ts`, `tvos/js/app.ts`, `tvos/js/fixtures/player-states.ts`. Tests: `tvos/js/playback.test.ts`,
`tvos/js/app.test.ts`, `tvos/js/screens/library.test.ts`.

**Interfaces — consumes** Tasks 9 to 14. **Produces:**

```ts
export interface PlaybackOpen { /* as now, and */ readonly title: { readonly id: string; readonly name: string } | null }
constructor(host, nas, controller, engine, app, cache: Pick<TitleCache, 'title'>)   // the app's own cache, sixth
/** An action of the player's screen. */
act(a: Action): void;
```

Decisions:
- One `Transport` per `Session`, disposed in `leave`. `observe` passes it each snapshot; `setActive(false)` calls `away()` before `engine.hold()`.
  `Playback.key('back')` becomes the screen's `back()`; `RemoteKey` loses `'back'`.
- `state.paused` is held, or `engineState === 'paused'` with `scanRate === 0`: the engine calls a scan paused.
- The title is `discTitle({ discName, discId, title }, detail, …)`, following the playlist; `detail` comes from the cache without anyone
  waiting for it, and its failure is only logged. Without a title it is the disc's name.
- `ask` is the spec's: "Stop playing?", the bar's title as the line, `Stop` first, then `Keep playing`.
- The bar's time changes the state only while the bar is up, so `changed()` needs no throttle of its own.

- [ ] **Step 1: Change the tests that pin the old remote.** With helpers in `setUp`: `tap(key)` (down, up), `hold(key)` (down, held, up) and
  `leave()` (Back, then `{ do: 'stop' }`):
  - "opens the pop-up on Select, closes it on Back without stopping…" and "closes the pop-up on Back while held too…" open it with `hold('select')`; the next Back asks;
  - "gives a menu the arrows and Select, and never seeks" keeps its menu half; its other half goes, as arrows over the film now skip;
  - "pauses and plays", "holds a disc that refuses to pause", "holds playback and saves the place…" use `tap('playPause')` and expect the bar;
  - the tests that stop with `key('back')`, and those of `app.test.ts` that go back from the player, use `leave()`; one of them keeps a plain Back while opening, which still leaves at once.
- [ ] **Step 2: New failing tests**, on the real engine:

```ts
it('skips ten seconds, and the bar and the player agree on where')        // disc-textst from 0: snapshot within 1 s of 10e6, bar.time '0:10'
it('goes to a chapter and closes what was up')                            // chapter 1 -> within 1 s of 10e6, bar null, panel null
it('stays paused through a skip')
it('scans, says so, is not paused meanwhile, and plays on at the release')   // scan.rate '×2', paused false; then playing, scan null
it('says what the disc forbids and leaves the time alone')                // disc-menu's feature masks time search: message "The disc doesn't allow this here."
it('opens the pop-up from its button, and the top menu from the last one')   // disc-menu
it('says why the pop-up will not open while paused')
it('skips under a hold: paused where the disc lets it, playing on where not')
it('names the episode, and the disc while its title is not known')        // a cache answered by hand
it('keeps the bar away from a Java menu')                                 // disc-bdj-menu, bdjMenuVisible: arrows reach Java, bar null
it('shows no question once the film has ended or failed')                 // ask up at the end of the playlist: the screen below comes back
it('sends no state for the time with nothing up')                         // shown.length unchanged over 3 s of playing
```

- [ ] **Step 3:** `npx vitest run tvos/js/playback.test.ts tvos/js/app.test.ts`. Expected: FAIL. **Step 4:** Implement; delete what moved to `Transport`. In `player-states.ts` open the menu with a hold.
- [ ] **Step 5:** `npm run tvos:states`; **types**; **tv**. Expected: pass. **Step 6:** Commit `feat(tvos): the bar, its keys and the question while something plays`.

### Task 16: sound, subtitles and quality

**Files:** Modify `tvos/js/playback.ts` and its test.

**Interfaces — consumes** Task 10, `withTime` (Task 12). **Produces:** the actions `sound`, `subtitle` and `level` in `Playback.act`, and `state.panel`.
`followAudio` and a pick share one private `switchLevel(at: LevelAt)`, whose failure is said as "Couldn't switch quality: …".

Decisions: every action finds its row in the panel as it is now and does nothing if that row is gone, `available: false` or already `shown`; a masked
one goes through `allow`. At a level `sound` is `switchLevel({ level: at.level, audio: track })`. Quality is
`pickAt(at, level, selectedAudio)`. While `levelSwitch` is `'switching'`, `busy` is "Switching quality…" at once. `LevelState.notice` is said when it changes
(subscribe to the level session). The `audio-track` notice is not said while the panel is open. `wasmCoding` is kept from the launch.

- [ ] **Step 1: Failing tests:**

```ts
it('changes the sound and keeps the panel, saying nothing')               // disc-levels: sound 2 -> selectedAudio 2, row shown, message null
it('turns the subtitles off and on')                                      // disc-subs
it('does not change what the disc forbids')                               // disc-subs playlist 00001 masks pgChange: selection unchanged, row not available
it('changes the quality in place')                                        // time within 1 s, still paused if it was, bar title the same, one DELETE of the old viewing
it('asks for one quality after the other')                                // two picks: the second level request goes out after the first answer
it('switches the level for another sound at a level')
it('leaves the quality alone when the NAS is busy, and says so')
it('says when a quality could not be had, and goes on playing')
it('comes back with the reason when the switch closes the disc')
it('cannot choose Original without a decoder for it')                     // wasmCoding 'mpeg2'
```

- [ ] **Step 2:** `npx vitest run tvos/js/playback.test.ts`. Expected: FAIL. **Step 3:** Implement. **Step 4:** `npm run tvos:states`, **types**, **tv**.
- [ ] **Step 5:** Commit `feat(tvos): choosing sound, subtitles and quality while playing`.

---

## Part D: the television's side

### Task 17: recorded states

**Files:** Modify `tvos/js/fixtures/player-states.ts`; generated `tvos/app/Tests/player-states.json`.

**Interfaces — produces**, in `player` beside the six there: `bar`, `barPaused`, `barScrubbing`, `barScanning`, `barMasked` (disc-menu's
feature), `panelChapters`, `panelSound`, `panelSubtitles`, `panelQuality`, `panelMasked`, `ask`, `switching`. Each comes from the real `Playback`
by the actions a viewer sends; the disc is `disc-levels` where two sound tracks and qualities matter, with a made-up title in the cache.

- [ ] **Step 1: Failing test** in `tvos/js/view-state.test.ts`: `recordedPlayers()` has exactly these names, and twice in a row gives equal JSON (no clock leaks in).
- [ ] **Step 2:** Run it. Expected: FAIL. **Step 3:** Record them. **Step 4:** `npm run tvos:states`, **tv**, **swift** `ContractTests`. Expected: pass.
- [ ] **Step 5:** Commit `test(tvos): the player's bar, panel and question as recorded states`.

### Task 18: presses, holds and swipes

**Files:** Create `tvos/app/Sources/Player/RemoteReader.swift`, `tvos/app/Tests/RemoteReaderTests.swift`. Modify `Remote.swift` and
`tvos/app/Tests/PlayerTests.swift`.

**Interfaces — produces:**

```swift
/** What the remote's presses and touches mean as actions, for the picture and the timeline alike. It moves nothing itself. */
@MainActor final class RemoteReader {
    init(clock: CycleClock = RealClock(), send: @escaping (Action) -> Void)
    /** What is on the screen now. */
    var bar: PlayerBar?; var menuUp: Bool
    /** The marker under the thumb (µs), which moves before the script has heard of it; nil with no scrub. */
    private(set) var marker: Double?
    var markerMoved: (() -> Void)?
    func pressed(_ key: ActionKey); func released(_ key: ActionKey); func cancelled(_ key: ActionKey)
    func touched(); func moved(_ translation: CGPoint, speed: Double, across width: Double); func lifted()
    /** How far (µs) a swipe goes: `travel` in widths of the surface, `speed` in widths a second. */
    static func distance(_ travel: Double, speed: Double, durationUs: Double) -> Double
}
```

Decisions:
- `held` is sent 0.5 s after `down` for Select, Left and Right with no menu up. `cancelled` after `held` sends `up`; before it, nothing, and the script's next `down` replaces the press.
- A touch has one axis, by its first clear movement (40 pt), until the finger lifts. While a key is down, and until the finger lifts after it, movement is ignored.
- In a menu a swipe is one arrow, down and up, once a touch. With no bar up, a horizontal swipe sends Up (which shows the bar) and starts moving the marker from the bar's time once the bar is there; a vertical one sends Up or Down.
- With the bar up and `canSeek`, a horizontal swipe moves the marker, sending `scrub` at most every 0.1 s and once more on lifting. Without `canSeek` it sends one `scrub` at the bar's time, which the script answers with why.
- With a marker, Select sends `seek` at the marker in place of the key. Play/Pause sends a last `scrub`, then the key. After Left or Right the marker follows `bar.scrub.timeUs` until the finger moves again. When `bar.scrub` goes from something to null, or the bar goes, the marker goes too.
- `PlayerController` replaces its four swipe recognisers by one pan recogniser for indirect touches and feeds the reader; Menu stays `.back` on the press.

- [ ] **Step 1: Failing tests**, with the stepped clock of `IdleCycleTests`:

```swift
func testAShortPressIsATapAndALongOneAHold()        // down, up; down, held (at 0.5 s), up
func testAMenuGetsNoHolds()
func testACancelledPress()                          // before 0.5 s: down only; after: down, held, up
func testAClickMovesNothing()                       // movement during and after a press, until the finger lifts: no scrub
func testASwipeKeepsItsDirection()
func testASwipeInAMenuIsOneArrow()
func testASwipeOverTheFilmShowsTheBarThenScrubs()   // no left or right key is ever sent
func testAScrubIsSaidTenTimesASecondAtMostAndOnLifting()
func testSelectSeeksToTheMarkerAndPlayPauseSaysItFirst()
func testTheMarkerGoesWithTheScripts()              // scrub nil: marker nil; after Left it takes scrub.timeUs
func testAMaskedTimelineMovesNoMarker()
func testHowFarASwipeGoes()                         // distance(1, speed 0.3) = 0.05 of the film, distance(1, speed 4) = 0.25, never less for a faster one, and signed
```

- [ ] **Step 2:** **xcode**, **swift** `RemoteReaderTests`. Expected: does not compile, no `RemoteReader`. **Step 3:** Implement. `testEveryButtonOfTheRemoteIsTheScripts` now calls the reader.
- [ ] **Step 4:** **swift**. Expected: pass. **Step 5:** Commit `feat(tvos): holds and swipes of the remote`.

### Task 19: the bar

**Files:** Create `tvos/app/Sources/Views/PlayerBarView.swift`, `tvos/app/Tests/PlayerBarTests.swift`, pictures in `tvos/app/Tests/Snapshots/`.
Modify `PlayerView.swift`, `Remote.swift` (`PlayerSurface.canBecomeFocused` is false with the bar, panel or question up).

**Interfaces — consumes** Task 18's reader, one shared by the picture and the timeline. **Produces:**

```swift
enum BarPlace: Hashable { case timeline, chapter, button(String) }
struct PlayerBarView: View { let bar: PlayerBar; let paused: Bool; let reader: RemoteReader; let focus: FocusState<BarPlace?>.Binding; let inFront: Bool; let send: (Action) -> Void }
/** Sends `hideControls` once 5 s have passed with no key, touch or move of the focus, while the bar may hide. */
@MainActor final class HideTimer {
    static let wait = 5.0
    init(clock: CycleClock = RealClock(), send: @escaping (Action) -> Void)
    func update(mayHide: Bool, voiceOver: Bool); func touched(); func stop()
}
/** The timeline as VoiceOver says it: "12 minutes 41 seconds of 24 minutes, Chapter 4". */
func spokenTime(_ bar: PlayerBar) -> String
```

Decisions: layout as in the spec's 7.1, from `Theme` and `FocusLight` only. The timeline is a focusable `UIView` whose presses of Up and Down go on to
the focus engine and whose other keys go to the reader; it is an adjustable element named "Timeline" that sends Left or Right as a tap. The chapter line sends
`skipChapter` on Left and Right and `panel(.chapters)` on Select, and is adjustable the same way. Buttons with `available: false` are dimmed and disabled.
Back is `.onExitCommand { send(.back) }`; Play/Pause outside the timeline is `.onPlayPauseCommand`, sending the key down and up. Notices move above the
bar. While the bar is up the pause sign stands beside the time instead of in the middle. The idle timer rule stays on `state.paused`.

- [ ] **Step 1: Failing tests.** Snapshots `player-bar`, `player-barPaused`, `player-barScrubbing`, `player-barScanning`, `player-barMasked`, and one with a message over the bar. Then:

```swift
func testTheTimelineHasTheFocusWhenTheBarOpensAndThePictureWhenItCloses()
func testTheFocusGoesToTheTimelineWhenItsButtonGoes()            // button in focus becomes unavailable, or leaves the list
func testAMaskedTimelineCanStillHaveTheFocus()
func testTheBarHidesAfterFiveSecondsAloneAndNeverWithVoiceOver() // HideTimer: a touch at 4 s starts again; mayHide false stops; voiceOver never sends
func testWhatVoiceOverIsTold()                                   // spokenTime; an hour is said, and no chapter without chapters
```

- [ ] **Step 2:** **xcode**, **swift** `PlayerBarTests`. Expected: does not compile. **Step 3:** Implement; the bar slides and fades in, or only appears with Reduce Motion; it is announced as it comes.
- [ ] **Step 4:** Record the pictures and look at them: words readable over white, inside the 90 pt margins, no colour outside `Theme`. **swift**. Expected: pass.
- [ ] **Step 5:** Commit `feat(tvos): the player's bar on the television`.

### Task 20: the panel and the question

**Files:** Create `tvos/app/Sources/Views/PlayerPanelView.swift`, `PlayerAskView.swift`, `tvos/app/Tests/PlayerPanelTests.swift`, pictures. Modify `PlayerView.swift`.

**Interfaces — produces:**

```swift
enum PanelPlace: Hashable { case tab(PanelTab), row(String) }
struct PlayerPanelView: View { let panel: PlayerPanel; let send: (Action) -> Void }
struct PlayerAskView: View { let ask: PlayerAsk; let send: (Action) -> Void }
```

Decisions: at most the upper half, from the top, `glassStrong`; tabs look and work as `TabStyle` in `TabBar.swift` and moving to one sends nothing. It opens on the
`shown` row (`inList`, scrolled to it), else on the tab; a row list without one opens on its first row. Rows with `available: false` keep the focus reachable, so that their reason can be
read, but send nothing. The question takes the focus on its first choice. Both use `.onExitCommand { send(.back) }`. When the panel closes over a bar, the
focus returns to the button of the tab it was opened at. The question lies above everything else, and nothing under it can be focused.

- [ ] **Step 1: Failing tests.** Snapshots of the five panel states, `player-ask` and `player-switching`. Then:

```swift
func testThePanelOpensOnTheRowInUseFromAButtonAndOnTheTabsFromTheFilm()
func testMovingAlongTheTabsShowsTheirRowsAndSendsNothing()
func testAMaskedRowIsReachedAndSendsNothing()
func testTheFocusComesBackToTheButtonThatOpenedThePanel()
func testTheMarkMovesAndTheFocusStaysAfterAChoice()              // a new state with another row shown
func testTheQuestionStartsAtStopAndLeavesTheFocusWhereItWas()    // over the bar's button; over a disc's menu the picture gets it back
func testNothingIsLeftWithoutFocus()                             // the panel, then the question, closed by one state at once: the picture has it
```

- [ ] **Step 2:** **xcode**, **swift** `PlayerPanelTests`. Expected: does not compile. **Step 3:** Implement; rows read label then detail, the one in use has the selected trait, a tab the tab trait; both are announced.
- [ ] **Step 4:** Record the pictures and look at them; the panel's lower edge is at or above 540 pt. **swift**. Expected: pass.
- [ ] **Step 5:** Commit `feat(tvos): the player's panel, and the question before it stops`.

---

## Part E: the whole of it

### Task 21: with the remote's keys, on recorded states and end to end

**Files:** Modify `tvos/app/RemoteTests/PlayerRemoteTests.swift`, `RemoteTestCase.swift`, `EndToEndRemoteTests.swift`, `tvos/tools/sim-e2e.ts`.

**Interfaces — produces:** `RemoteTestCase.leave()`: Menu until the "Stop" button exists (at most three times), then Select, then the player is gone. It
starts with Play/Pause when told `pausing: true`, so that a four-second episode does not end under it.

- [ ] **Step 1: On states from a file** (no script running). Extend `testEveryButtonReachesThePlayer`: on `playing`, `press(.select, forDuration: 1)` sends `select` down, held, up, and Right the same way. Add:
  - `testTheBarsPlacesAreReached` (`bar`): Right on the timeline sends a tap of the key; Up then Right sends `skipChapter` forward; down to the buttons, every one is reached and sends its own action; Menu sends `back`;
  - `testThePanelsRowsAreReached` (`panelSound`, `panelMasked`): each row in turn, a masked one sending nothing;
  - `testTheQuestionIsAnswered` (`ask`): Select sends `stop`; Right and Select `keepPlaying`; Menu `back`.
- [ ] **Step 2:** **remote** `PlayerRemoteTests`. Expected: pass, the tests that need a NAS skipped. Fix what fails in the views, not in the tests.
- [ ] **Step 3: End to end.** In `testPairsByTypingACodeAndPlays` the episode leaves with `leave(pausing: true)`. The disc ("Vol.2", twelve seconds, chapters every four) goes:
  Select and Select (paused, the bar up); Left, which stops at 0:00, then Right once: the bar says 0:10 (`e2e-bar`; from where it was paused, ten seconds more could be the film's end); Down to the buttons, Chapters, the row in use is "Chapter 3" (`e2e-panel`); Up to "Chapter 2", Select: panel and bar gone, still paused;
  Select: the bar says 0:04; Menu closes it, Menu asks (`e2e-ask`); Right and Select keep playing: the player is there, paused; `leave()`.
  The last test and `testADiscsMenuAndLeavingTheApp` leave with `leave()`.
- [ ] **Step 4:** In `sim-e2e.ts` add the three pictures to `SHOTS`; the disc's place is now the chapter's start: `at > 3.5 && at < 5`. The second run's check (`then > at + 2 && then < 12`) stays.
- [ ] **Step 5:** `npx tsx tvos/tools/sim-e2e.ts`. Expected: it ends with `passed`. Then, against `npx tsx tvos/tools/standin.ts`, **remote** `PlayerRemoteTests` with `TEST_RUNNER_NAS` and `TEST_RUNNER_CODE` as `tvos/README.md` says. Expected: pass, nothing skipped.
- [ ] **Step 6:** Commit `test(tvos): the player's controls by the remote, on states and end to end`.

### Task 22: the documentation

**Files:** Modify `tvos/README.md`, `docs/known-issues.md`, `docs/roadmap.md`, `CLAUDE.md`, `CHANGELOG.md`; the spec and this plan are committed with it if
they are not in the repo yet.

- [ ] **Step 1:** `tvos/README.md`: "What it does" describes the bar, the panel, holding, scanning, scrubbing, both menus and the question, with the key map; "What is not built" loses its first bullet and keeps the spec's non-goals; the test section names the new test files and what `sim-e2e.ts` now does.
- [ ] **Step 2:** `docs/known-issues.md`, "Apple TV app (first stage)": a program that leaves something drawn keeps the bar and the arrows away; arrows no longer reach a program that shows nothing; an older Siri Remote cannot skip by ten seconds or scan; a playlist may start with a text subtitle track the television cannot draw, listed as not playable; the times and swipe distances are untuned; swipes are tested only through their handler; VoiceOver and Reduce Motion as before. The entry that says Menu leaves at once is corrected.
- [ ] **Step 3:** `docs/roadmap.md`: the player controls row keeps only the next episode, text subtitles, menu sounds and the title list; the owner's check row gains this plan's last section.
- [ ] **Step 4:** `CLAUDE.md`: after the "Apple TV app, first stage" row, `| Apple TV playback controls (the transport bar, the panel, skipping, scanning and scrubbing with the remote) | 2026-12-26-apple-tv-playback-controls-design.md |`, the file name in backticks as the others are.
- [ ] **Step 5:** `CHANGELOG.md`: the Unreleased Apple TV entry says "It has no seeking or sound and subtitle menus yet.", which is no longer true. Replace that sentence with what the controls do, and that Select shows them while holding Select opens a disc's pop-up menu. The site itself changes in nothing a person sees, so there is no other line.
- [ ] **Step 6:** `npx vitest run tests/documentation.test.ts`; `npm run licence-check`; **types**; `npm test`. Expected: pass. A failure that is not this work's is named, not worked around.
- [ ] **Step 7:** Commit `docs: the Apple TV app's playback controls`.

---

## What only the owner can check, on the television

No step above claims any of these.

- How swiping feels: how far a swipe goes, slow and quick, and whether picking the remote up shows the bar too often.
- Whether 0.5 s for a hold, 2 s a scan step and 5 s until the bar hides are right.
- How soon the bar comes after Select, how long a skip takes over the NAS, how many pictures a second a scan shows. The script has no JIT there, and the simulator says nothing about it.
- The bar and the panel over an HDR film.
- Real BD-J discs: whether one leaves something drawn during the film, which keeps the bar away, and how Fast forward and Pause behave where a program takes them.
- A quality change on a real disc, up and down.
- VoiceOver and Reduce Motion, switched on.

## Self-review

- **Coverage.** 5.2: Tasks 1-6. 5.3: 9. 5.4: 7, 12, 15. 6.1: 12, 18. 6.2: 12, 15, 18-20. 6.3, 6.5: 13, 18. 6.4: 14. 6.6: 12, 15, 20. 7.1: 11, 19. 7.2: 10, 16, 20. 7.3: 16. 7.4-7.6: 11, 19, 20. 8.1: 10-14. 8.2: 12, 14, 15. 8.3: nothing to build. TextST in 7.2: 8, 10. 9: 17, 21 and each task. 10: the section above. 11: 22. 12: calls 1-2 Task 12; 3 Tasks 12, 18; 4 Task 14; 5 Task 13; 6 Task 18; 7-10 Tasks 12, 19; 11 Task 19; 12-14 Tasks 13, 16, 20; 15-17 Tasks 10-12; 18-19 Task 12.
- **Order.** No task consumes a later one. Between Tasks 15 and 20 the script asks before stopping and the app cannot draw the question yet, so the tests with the script running (skipped without a NAS) are run again only in Task 21; every other check stays green.
- **Types.** `TransportView` is declared in Task 11 and used by 12 to 15; `KeyPhase` (script) in Task 9; Swift's `RemoteReader` in 18 and used by 19.
- **Review Focus.** 1: Task 13, quick presses. 2: Task 12, a release under a menu; Task 14, the same after a scan. 3: Task 14, let go early, a menu, the app leaving; Task 18, a cancelled press. 4: Task 12, a menu; Task 13, another playlist; Task 15, the film ending; Tasks 19 and 20, the focus. 5: Task 13, a skip masked meanwhile; Task 16, a row the disc forbids.
