# Exact HDMV Resume Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A place saved from an HDMV title records where the disc's program was parked, and a resume puts the VM back there; places without that record get a search that follows the title's jumps.

**Architecture:** The HDMV VM gains `position()` and `restore()` beside the libbluray port. `Navigator.resumeTitle` takes an optional position and tries it, then a search across JUMP_OBJECT/CALL_OBJECT, then returns false (the player then plays directly on held registers, which already exists). The position rides as an optional `program` field on `PlaceState`, `StartPoint.hdmv` and `PlaybackPlace`.

**Tech Stack:** TypeScript (strict, `verbatimModuleSyntax`), Vitest.

**Spec:** `docs/superpowers/specs/2026-12-02-exact-hdmv-resume-design.md`. Read it and the repo's `CLAUDE.md` first.

## Global Constraints

- Everything added to `vm.ts` and `navigator.ts` is "Not in libbluray" code beside the port (say so in its doc comment, as `resumeInto` and `resumeTitle` do). No ported function changes behaviour; `tests/vm-trace` goldens are not regenerated.
- Absent and null `program` mean the same everywhere: no position.
- A position that doesn't fit is ignored, never an error: resume falls to the search, then to direct playback.
- Every export has a doc comment; no comment names planning history, task numbers or this plan (`npx vitest run tests/documentation.test.ts`).
- After any change under `packages/*/src`: `npm run devsite:model` before `npm test`. A type added to a package's root barrel is added to its `public-api.txt` (`tests/public-api.test.ts`).
- Made-up names only in tests and docs (the repo is public).
- Commit messages end with the attribution line the session gives. Commit on `main` only as the owner directs; do not push.

## Review Focus

1. A position saved from another version of the disc (object index past the end, pc past the object, the command at `playing` no longer a PLAY_PL*): the resume uses the search instead. Test in Task 2.
2. A malformed position from the device's own store, which no server validates (`rand` not digits, negative or fractional numbers, `nvTimer.remainingS` out of range): `positionFits` is false and nothing throws. Test in Task 1.
3. Objects that jump to each other in a loop, or a JUMP_OBJECT whose register operand names no object: the search ends and skips it. Test in Task 2.
4. A place read while the VM is not parked on a playlist (a button's command list running, a program running): the place has no `program`. Test in Task 1.
5. A second resume: a place read straight after an exact resume carries the same position it was resumed with. Test in Task 3.

---

### Task 0: Commit what the design builds on

**Files:** already modified in the working tree: `packages/engine/src/player.ts`, `packages/engine/src/player.test.ts`, `CHANGELOG.md`, `docs/known-issues.md`; new: the spec and this plan.

- [ ] **Step 1: Verify** `npx vitest run packages/engine/src/player.test.ts -t "resume"`. Expected: all pass (the three tests about the Top Menu key and held registers among them).
- [ ] **Step 2: Commit the fix** (the four modified files): `fix(engine): Top Menu after a direct resume, and an HDMV place keeps its registers when its playlist plays directly`.
- [ ] **Step 3: Commit the spec and plan:** `docs: exact HDMV resume design and plan`.

### Task 1: The VM's position

**Files:**
- Modify: `packages/engine/src/protocol.ts` (the type), `packages/engine/src/hdmv/vm.ts`
- Test: `packages/engine/src/hdmv/vm.test.ts`

**Interfaces:**
- Produces, in `protocol.ts` (exported, documented; add to the engine's root barrel and `public-api.txt` if `PlaceState` is there, which it is):

```ts
export interface ProgramPosition {
  readonly playing: { readonly object: number; readonly pc: number };
  readonly suspended: { readonly object: number; readonly pc: number } | null;
  readonly rand: string;
  readonly nvTimer: { readonly object: number; readonly remainingS: number } | null;
}
```

- Produces, in `vm.ts`:
  - `export function positionFits(movieObjects: MovieObjects, p: ProgramPosition): boolean`: true when `playing.object` and (if set) `suspended.object` index existing objects, each `pc` is an integer inside its object's `cmds`, the command at `playing` is PLAY_PL, PLAY_PL_PI or PLAY_PL_PM (reuse the check in `suspendedAtPlayPl`), `rand` matches `/^\d{1,20}$/` and is below 2^64, and `nvTimer` (if set) names an existing object with `remainingS` an integer 0 to 300. Must not throw on any JSON value in any field (wrong types included).
  - `HdmvVm.position(): ProgramPosition | null`: null unless `object` and `igObject` are null and `playingObject` is set. Objects by index in `movieObjects.objects`. `nvTimer` is null when `nvTimer.time` is 0, else `remainingS = clamp(time − now in s, 0, 300)`.
  - `HdmvVm.restore(p: ProgramPosition): boolean`: false, changing nothing, when `!positionFits`. Else: no running object, no IG object, playing and suspended set from `p`, `rand = BigInt(p.rand)`, timer expiry `now + remainingS` (or cleared). Does not write PSR9 (the registers are restored separately).

- [ ] **Step 1: Write the failing tests** in `vm.test.ts`, a `describe('HdmvVm position and restore')` using the file's `vm()` and `runAll()` helpers:

  - `position is null while a program runs and set once parked on a playlist`: objects `[{ cmds: [asm.playPl(imm(5)), asm.nop()] }]`; before `selectObject`/run → `position()` null; after running to the PLAY_PL event → `{ playing: { object: 0, pc: 0 }, suspended: null, rand: <digits>, nvTimer: null }`.
  - `position is null while a button's command list runs` (Review Focus 4): park on a playlist, start an IG object as the existing IG tests in this file do, assert null before it ends.
  - `restore continues after the PLAY_PL when the playlist ends`: fresh VM over objects `[idle, { cmds: [asm.nop(), asm.playPl(imm(1)), asm.playPl(imm(2))] }]`; `restore({ playing: { object: 1, pc: 1 }, suspended: null, rand: '1', nvTimer: null })` is true; `resume()` then run → a PLAY_PL event for playlist 2.
  - `a RESUME after restore goes back to the suspended object`: restore with `suspended: { object: 1, pc: 1 }` where that command is a PLAY_PL and the object has `resumeIntention`; run an object that executes `asm.resume()`; assert the VM is parked at object 1 pc 1 again (`position().playing`).
  - `RND after restore continues the original sequence`: VM A (seed 1) runs `rnd` twice then parks; take `position()`; A resumes and runs `rnd` into a register; VM B restores the position, resumes, runs the same `rnd`; registers equal.
  - `refuses a position that does not fit, changing nothing` (Review Focus 1, 2), `it.each` over: object 99; pc past the object; `playing` at a `nop`; `rand: 'abc'`, `'-1'`, `'1.5'`, 21 digits, `'18446744073709551616'`; `remainingS: 301`, `-1`, `1.5`; `nvTimer.object: 99`; and non-object garbage cast through `unknown` (`playing: null`, `rand: 5`). Each: `positionFits` false, `restore` false, `position()` unchanged.
  - `the navigation timer comes back with its seconds left`: `vi.useFakeTimers`; SET_NV_TIMER 100 s for object 0, park, advance 40 s, `position().nvTimer` → `{ object: 0, remainingS: 60 }`; restore into a fresh VM, `position().nvTimer` → the same.

- [ ] **Step 2: Run** `npx vitest run packages/engine/src/hdmv/vm.test.ts -t "position and restore"`. Expected: FAIL (`position` is not a function).
- [ ] **Step 3: Implement** the type, `positionFits`, `position` and `restore` as specified. Keep `resumeInto` (Task 2's search still uses it).
- [ ] **Step 4: Run** the whole file: `npx vitest run packages/engine/src/hdmv/vm.test.ts`. Expected: PASS.
- [ ] **Step 5:** `npm run devsite:model && npx vitest run tests/documentation.test.ts tests/public-api.test.ts`. Expected: PASS. Commit: `feat(engine): the HDMV VM reports and restores where its program is parked`.

### Task 2: resumeTitle takes a position, and its search follows jumps

**Files:**
- Modify: `packages/engine/src/nav/navigator.ts` (`resumeTitle`, `findPlayPl` at about lines 376–425)
- Test: `packages/engine/src/nav/navigator.test.ts` (`describe('Navigator resumeTitle')`, about line 163)

**Interfaces:**
- Consumes: `ProgramPosition`, `positionFits`, `HdmvVm.restore`, `HdmvVm.position`, `HdmvVm.resumeInto` (Task 1).
- Produces:
  - `Navigator.resumeTitle(title: number, playlist: number, at: PlayAt, program?: ProgramPosition | null): 'position' | 'search' | false`. A string where it returned `true` before; callers that test truthiness keep working. False changes nothing, as today.
  - `Navigator.programPosition(): ProgramPosition | null`: the VM's `position()` when the title type is `hdmv` and a VM exists, else null.

Order inside `resumeTitle`, after the existing "title is an HDMV title" check:
1. `program` given and `positionFits(movieObjects, program)` → after `createVm()`, `vm.restore(program)`; result `'position'`. The playlist operand at `playing` is not compared with `playlist` (spec: a button command may have changed the register).
2. Else the search → `vm.resumeInto(objectId, pc)`; result `'search'`.
3. Else false, before `dropVm()`.

The search (replaces the single-object `findPlayPl` call): a queue starting with the title's movie object id and a visited set. For each object, in order: if `findPlayPl(mobj, playlist)` finds a pc, return `{ object, pc }`. Otherwise enqueue, in command order, the target of every JUMP_OBJECT and CALL_OBJECT (`InsnGroup.BRANCH`, `BranchSub.JUMP`, `JumpOpt.JUMP_OBJECT` / `CALL_OBJECT`), operand read as `findPlayPl` reads its operand (immediate, PSR or GPR from the registers now), skipping targets that are visited or index no object. JUMP_TITLE and CALL_TITLE are not followed. Conditions are not evaluated.

- [ ] **Step 1: Write the failing tests** in the existing describe, with its `setup`, `idle`, `flush` and `port.onOpen` pattern (index: title 1 is object 2):

  - `resumes at a saved position in an object the title jumps to`: objects `[idle, idle, { cmds: [asm.jumpObject(imm(3))] }, { cmds: [asm.playPl(imm(0)), asm.playPl(imm(1)), asm.playPl(imm(0))] }]`, playlists 00000 and 00001; `resumeTitle(1, 1, at, { playing: { object: 3, pc: 1 }, suspended: null, rand: '1', nvTimer: null })` → `'position'`; port opened 00001 at `at`; after `playlistEnded()` the port plays 00000 (pc 2); `nav.programPosition()` before the end equals the position passed in.
  - `a position wins over the search`: same disc but object 3 plays 00001 at pc 0 and pc 1; position at pc 1 → after the end, the command after pc 1 runs, not the one after pc 0.
  - `a position that does not fit falls to the search` (Review Focus 1): `playing: { object: 9, pc: 0 }` → `'search'`, and the playlist's end continues after the searched PLAY_PL.
  - `the search follows JUMP_OBJECT and CALL_OBJECT`: title object `[asm.callObject(imm(3))]`, object 3 `[asm.jumpObject(reg(7))]` with `regs.gprWrite(7, 4)`, object 4 `[asm.playPl(imm(1)), asm.playPl(imm(0))]` → `'search'`; end → plays 00000.
  - `the search ends on a loop and skips a jump to no object` (Review Focus 3): object 2 `[asm.jumpObject(imm(3)), asm.jumpObject(imm(99))]`, object 3 `[asm.jumpObject(imm(2))]` → false, `port.calls` empty, `events` empty.
  - `the search does not follow a jump to another title`: title object `[asm.jumpTitle(imm(2))]`, title 2's object plays 00001 → false.
  - Update the two existing tests' `toBe(true)` to `toBe('search')`.

- [ ] **Step 2: Run** `npx vitest run packages/engine/src/nav/navigator.test.ts -t "resumeTitle"`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** as specified. Update `resumeTitle`'s doc comment to describe the three outcomes.
- [ ] **Step 4: Run** `npx vitest run packages/engine/src/nav/navigator.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(engine): an HDMV resume restores the program's saved position, and its search follows the title's jumps`.

### Task 3: The player and the protocol carry the position

**Files:**
- Modify: `packages/engine/src/protocol.ts` (`StartPoint.hdmv`, `PlaceState`), `packages/engine/src/player.ts` (`openAt` about line 2010, `readPlace` about line 2070)
- Test: `packages/engine/src/player.test.ts` (`describe('Player opening at a place (resume)')`)

**Interfaces:**
- Consumes: `Navigator.resumeTitle(…, program)`, `Navigator.programPosition()` (Task 2).
- Produces:
  - `StartPoint.hdmv` gains `readonly program?: ProgramPosition | null`.
  - `PlaceState` gains `readonly program?: ProgramPosition | null`: set (possibly null) only on a `mode: 'hdmv'` place read from a running navigator; left out of every other place, including one read from held registers.
  - `openAt` logs through `deps.log` which way an HDMV resume went: `Title <n> resumed at its saved position` / `Title <n> resumed by search` / the existing "never plays playlist" line.

- [ ] **Step 1: Write the failing tests**, reusing the `indirectTitle()` harness already in that describe (title 1 → object 2 jumps to object 3, which plays 00001; the top menu, object 1, copies GPR 100 to GPR 200 and plays 00000). Extend object 3 to `[asm.playPl(imm(1)), asm.playPl(imm(0))]` and check the existing tests that use `indirectTitle` still hold.

  - `a place read mid-playlist carries the program's position`: open the disc normally through a First Play that jumps to title 1 (give `indirectTitle` an option for object 0 `[asm.jumpTitle(imm(1))]`), wait for 00001 to play, `readPlace` → `mode: 'hdmv'`, `program: { playing: { object: 3, pc: 0 }, suspended: null, rand: expect.stringMatching(/^\d+$/), nvTimer: null }`.
  - `resumes exactly with a saved position, and reads the same position back` (Review Focus 5): open with `start.hdmv = { title: 1, psrs, gprs: { 100: 42 }, program }` → plays 00001 at the time; `readPlace` → `mode: 'hdmv'`, `title: 1`, `gprs` holding 100: 42, `program` equal to the one passed; then let the playlist end (as the neighbouring tests drive playback) → `chapterIds` ends with `'00000'` (the command after the PLAY_PL in object 3 ran under the navigator).
  - `resumes by search when the place has no position`: same start without `program` → `readPlace().mode` is `'hdmv'` and `program.playing` is `{ object: 3, pc: 0 }`. This replaces the expectation of the earlier test `keeps an HDMV place's registers when its title is resumed by playing the playlist directly`: that disc is now found by the search, so change that test's disc so the search also fails (object 2 `[asm.jumpTitle(imm(2))]`-style, or object 3 playing only 00000) and keep its assertions; do the same for the two Top Menu tests that rely on direct playback.
  - `a place read from held registers has no program field`: on the direct-playback disc, `'program' in place` is false.

- [ ] **Step 2: Run** `npx vitest run packages/engine/src/player.test.ts -t "resume"`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** `openAt` passes `hdmv.program` to `resumeTitle` and logs by its result; `readPlace` adds `program: nav.programPosition()` in the `navRegs` branch when the navigator is the HDMV `Navigator` (not `DvdNavigator`).
- [ ] **Step 4: Run** `npx vitest run packages/engine/src/player.test.ts packages/bdj/src/player-bdj.test.ts`. Expected: PASS (the first takes about two minutes).
- [ ] **Step 5:** `npm run devsite:model && npx vitest run tests/documentation.test.ts tests/public-api.test.ts tests/examples.test.ts`. Commit: `feat(engine): places carry the HDMV program's position through placeState and StartPoint`.

### Task 4: The place format, the NAS and the app

**Files:**
- Modify: `packages/nas/src/nas-api.ts` (`PlaybackPlace`, about line 716), `server/src/playback-store.ts` (`isPlaybackPlace`, about line 50), `src/ui/place-model.ts` (place built at about line 91; `resumeStart` at about line 146)
- Test: `server/src/playback-store.test.ts`, `src/ui/place-model.test.ts`

**Interfaces:**
- Consumes: the `ProgramPosition` shape (Task 1), `PlaceState.program`, `StartPoint.hdmv.program` (Task 3).
- Produces: `PlaybackPlace` gains `readonly program?: ProgramPosition | null`, with `ProgramPosition` declared again in `nas-api.ts` with the same fields (the nas package never imports the engine; the two must stay assignable both ways, which `place-model.ts` proves at compile time). Export it from the nas barrel and `public-api.txt` if `PlaybackPlace` is there, which it is.

- [ ] **Step 1: Write the failing tests.**

  `playback-store.test.ts`, with its `place()` helper:
  - `an older NAS keeps a field it does not know`: before changing the validator, `store.put` a place with `program` and read it back equal. This passes already; it pins the spec's compatibility claim. Run it first on its own and confirm PASS.
  - `takes a place with no program, a null one and a well-formed one`: `isPlaybackPlace` true for each; well-formed = `{ playing: { object: 3, pc: 1 }, suspended: { object: 2, pc: 0 }, rand: '18446744073709551615', nvTimer: { object: 0, remainingS: 300 } }` and the same with `suspended: null, nvTimer: null`.
  - `refuses a malformed program`, `it.each`: `program: 5`; missing `playing`; `pc: -1`; `object: 1.5`; `rand: 'x'`; `rand` of 21 digits; `remainingS: 301`; `suspended: 7`.

  `place-model.test.ts`:
  - `a place takes the program's position from the engine's place state`: the builder at line ~91 given `place.program` → the result's `program` equals it; given a state without it → the result has no `program` key.
  - `resumeStart hands the position back`: an `hdmv` place with `program` → `start.hdmv.program` equals it; without → `start.hdmv` has no `program` key.

- [ ] **Step 2: Run** `npx vitest run server/src/playback-store.test.ts src/ui/place-model.test.ts`. Expected: the new validator and model tests FAIL.
- [ ] **Step 3: Implement.** Validator limits: `object` and `pc` integers ≥ 0, `rand` `/^\d{1,20}$/`, `remainingS` integer 0 to 300. In `place-model.ts`, carry the field only when present and non-null (so old-shaped places stay byte-identical).
- [ ] **Step 4: Run** the two files again, then `npm run typecheck`. Expected: PASS. Check `src/ui/place-saver.ts`, `place-store.ts` and `src/ui/nas/wire-compat.ts` need nothing (they pass places through whole); if one rebuilds a place field by field, carry `program` there with a test.
- [ ] **Step 5:** `npm run devsite:model && npx vitest run tests/public-api.test.ts tests/documentation.test.ts`. Commit: `feat(nas): a place holds the HDMV program's position`.

### Task 5: Documentation and the full check

**Files:**
- Modify: `docs/known-issues.md` (the entry "Resume of an HDMV title is an approximation"), `docs/superpowers/specs/2026-10-20-permalinks-resume-design.md` (§6.3, HDMV bullet), `CHANGELOG.md` (Unreleased → Fixed), `docs/playing-discs.md` only if it describes what a resume brings back.

- [ ] **Step 1: known-issues.** Rewrite the entry: a place saved from this version on restores the program's exact position (playing and suspended objects, random state, timer, registers); what stays approximate: places saved before (the search: first match, conditions not evaluated, other titles not followed), the pop-up always comes back closed, an always-on menu comes back in its default button state, and a title whose playlist neither way finds plays directly on held registers. Keep the BD-J sentence.
- [ ] **Step 2: resume spec §6.3.** Add one sentence to the HDMV bullet pointing to `2026-12-02-exact-hdmv-resume-design.md` for how the position is saved and restored.
- [ ] **Step 3: changelog.** Replace the Unreleased "Resume" line with one covering both changes, in people's terms: resuming a Blu-ray with menus continues the disc's program where it was, so what happens after the episode and in its menus is what the disc would have done; Top Menu works after a resume.
- [ ] **Step 4: Full check.** `npm run devsite:model`, `npm run typecheck`, `npm test`, `npm run licence-check`. Expected: all pass. Then `npm run build` and `npx playwright test tests/e2e/nas.spec.ts -g "resume" --project=chromium` (stop any stale preview on :4173 first). Expected: PASS.
- [ ] **Step 5:** Commit: `docs: exact HDMV resume`. Do not push; report to the owner.
