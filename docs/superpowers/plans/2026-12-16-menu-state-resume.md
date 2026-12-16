# Menus Restored on Resume Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A place saved while an always-on HDMV menu shows a later page, another selected button or buttons a program changed resumes with that page, button and buttons; a pop-up still comes back closed.

**Architecture:** The graphics controller reads its always-on menu state (`MenuState`: page, page version, selected button, each group's enabled button) for `Player.readPlace`, and restores it once, after the first `INIT_MENU` of the resumed playlist, when it fits the composition. The navigator tells the page when the menu's layout (page or enabled buttons) changes, and the place saver writes at once on that and on `menuActive`. The state rides inside the place, so the local store, the NAS outbox and the NAS store carry it unchanged. Everything is off with `igAsLibbluray`.

**Tech Stack:** TypeScript, the engine worker (`packages/engine`), the Node server (`server/`), the app (`src/ui`), Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-16-menu-state-resume-design.md`

## Global Constraints

- `tests/vm-trace` goldens do not change and are never edited by hand. Everything new is behind the existing switch every libbluray comparison sets (`NavigatorDeps.igAsLibbluray`, `GraphicsControllerDeps.libbluray`): with it set, no menu state is read, no `menuLayout` event is emitted and nothing is restored.
- Pop-up menus are out: a pop-up composition never yields a `MenuState`, and `restoreMenu` refuses one.
- Compatibility: a place without `menu` resumes as today; an older player ignores the field; an older NAS stores it untouched; a `v` other than 1 is ignored by the player.
- A place applies only when the disc and playlist match (unchanged), and the menu state only when it fits the composition shown.
- NAS discs' places go through the pairing's outbox, never the local `places` store; nothing in this plan writes places anywhere new.
- `packages/engine/src/protocol.ts` changes first (Task 1); `packages/nas/src/nas-api.ts` re-declares the shape structurally (Task 3), as it does `ProgramPosition`.
- Every export has a doc comment; new files carry `SPDX-License-Identifier: LGPL-3.0-or-later`; the controller and navigator stay `LGPL-2.1-or-later` ports, and new code in them is marked "Not in libbluray" in its doc comment; no comment names planning history (task numbers, rulings).
- After any change under `packages/*/src`: `npm run devsite:model` before `npm test`. `tests/public-api.test.ts` and `tests/documentation.test.ts` must pass.
- Made-up titles only in tests and fixtures; nothing from `fixtures/local`.
- The user-facing change adds its line under `## Unreleased` in `CHANGELOG.md` (Task 4).

## Review Focus

1. With `igAsLibbluray` set, `menuState()` is null, no `menuLayout` is emitted and `restoreMenu` is never run: run `npx vitest run tests/vm-trace` and confirm no golden moved.
2. A place saved while a pop-up menu was open carries no `menu`, and resumes with the pop-up closed.
3. A saved state that does not fit (another page version, another group count, a button outside its group) leaves the menu exactly as `INIT_MENU` left it, and is not tried again on the next display set.
4. A menu loop resumed part-way restores the saved page when the program plays the loop again, and a viewer's key or seek before that drops the state.
5. An arrow key that only moves the selection writes no place; a page change or an ENABLE_BUTTON writes one at once.

---

### Task 1: The state, and reading it in the engine

**Files:**
- Modify: `packages/engine/src/protocol.ts` (`MenuState`, `PlaceState.menu`, `StartPoint.hdmv.menu`, `EngineEvent` `menuLayout`)
- Modify: `packages/engine/src/graphics/graphics-controller.ts` (`menuState`)
- Modify: `packages/engine/src/nav/navigator.ts` (`menuState`, `NavigatorEvent` `menuLayout`, emitted after each `runGc`)
- Modify: `packages/engine/src/player.ts` (`readPlace`, forwarding `menuLayout`)
- Test: `packages/engine/src/graphics/graphics-controller.test.ts`, `packages/engine/src/nav/navigator.test.ts`, `packages/engine/src/player.test.ts`

**Interfaces — Produces:**

```ts
// protocol.ts
/** The always-on menu an HDMV title showed when a place was read, for a resume to show it again. */
export interface MenuState {
  readonly v: 1;
  readonly page: number;
  readonly pageVersion: number;
  readonly button: number;
  readonly enabled: readonly number[];
}
// PlaceState
readonly menu?: MenuState | null;
// StartPoint['hdmv']
readonly menu?: MenuState | null;
// EngineEvent
| { readonly type: 'menuLayout'; readonly layout: { readonly page: number; readonly enabled: readonly number[] } | null }

// graphics-controller.ts
/** Not in libbluray: the shown always-on menu's state for a saved place; null for a pop-up composition, at the defaults, or while an activation is pending. Always null with `deps.libbluray`. */
menuState(): MenuState | null;

// navigator.ts
/** Not in libbluray: the controller's menu state while an HDMV title's program is parked; null otherwise and with `igAsLibbluray`. */
menuState(): MenuState | null;
// NavigatorEvent
| { readonly type: 'menuLayout'; readonly layout: { readonly page: number; readonly enabled: readonly number[] } | null }
```

Rules (spec 5.2): `menuState` is null with no complete display set, for `uiModel` 1, when the menu is not drawn (`igDrawn` false), while `activating` or `redrawAfterCommands`, and when PSR11 is 0, every group of the page holds its `defaultValidButton` and PSR10 equals what `findSelectedButtonId` would return. The navigator compares `{ page, enabled }` of `menuState()` with the last it emitted after every `runGc` and emits `menuLayout` on a difference (a selection change alone is not one); `resetGc` emits `null` when the last was not null. `Player.readPlace` adds `menu: navigator.menuState()` beside `program`; `held` places have none.

- [ ] **Step 1: tests.** Controller: null with no composition, for a pop-up composition open and closed (the pop-up builder in `graphics-controller.test.ts`), at the defaults, while activating; set after `setButtonPage`, `enableButton`, `disableButton`, and after a key moves the selection; `enabled` has one entry per group of the page; null with `libbluray: true`. Navigator: `menuLayout` emitted on SET_BUTTON_PAGE and ENABLE_BUTTON, not on a move; `null` after a reset; nothing emitted and `menuState()` null with `igAsLibbluray`; null while a button's commands run. Player: a place read on an always-on menu after a page change carries `menu` and `program`; one read with a pop-up open has no `menu`; `menuLayout` reaches `deps.emit`.
- [ ] **Step 2:** run `npx vitest run packages/engine/src/graphics/graphics-controller.test.ts packages/engine/src/nav/navigator.test.ts packages/engine/src/player.test.ts`. Expected: FAIL (`menuState` missing).
- [ ] **Step 3:** implement, protocol first.
- [ ] **Step 4:** run the three files again, then `npx vitest run tests/vm-trace`, `npm run devsite:model`, `npx vitest run tests/public-api.test.ts tests/documentation.test.ts`, `npm run typecheck`. Expected: PASS, no golden changed.
- [ ] **Step 5:** commit `feat(engine): a place reads the always-on menu's page and buttons`.

### Task 2: Restoring it after the first INIT_MENU

**Files:**
- Modify: `packages/engine/src/graphics/graphics-controller.ts` (`GcCtrl` `restoreMenu`, `run`'s third argument)
- Modify: `packages/engine/src/nav/navigator.ts` (`resumeTitle`, `launchPlaylist`, `menuToRestore`, the hook in `runGc('INIT_MENU')`, the drop rules)
- Modify: `packages/engine/src/player.ts` (`openAt` passes `start.hdmv.menu`, logs the outcome)
- Test: the same three test files

**Interfaces — Consumes:** `MenuState` (Task 1). **Produces:**

```ts
// graphics-controller.ts
export type GcCtrl = … | 'restoreMenu';
/** `menu`: the state `restoreMenu` puts back (ignored by every other control). */
run(ctrl: GcCtrl, param?: number, menu?: MenuState): { readonly result: number; readonly cmds: GcNavCmds };
// result of 'restoreMenu': 1 restored, -1 did not fit (nothing changed)

// navigator.ts
resumeTitle(title: number, playlist: number, at: PlayAt, program?: ProgramPosition | null, menu?: MenuState | null): 'position' | 'search' | false;
launchPlaylist(playlist: number, at: PlayAt, menu?: MenuState | null): number | false;
/** Not in libbluray: what became of a resumed place's menu state; null while none is waiting or none was given. */
menuRestoreOutcome(): 'restored' | 'unfit' | 'dropped' | null;
```

Rules (spec 5.3 and 5.5). Fit: `uiModel` 0; page `page` exists with `version === pageVersion` and `bogs.length === enabled.length`; each entry 0xFFFF or a button id of that group; `button` 0xFFFF or among `enabled`; `v === 1`. Restore: `selectPage(page, false)`, `inEffects = null`, write the groups' `enabledButton`, `selectButton(button)` if enabled else `findSelectedButtonId()`, `resetUserTimeout()`, `renderPage(0xffff, cmds)`. The navigator sets `menuToRestore = { menu, playlist }` only without `igAsLibbluray`; after the first `INIT_MENU` while it is set (and the playing playlist is that playlist) it runs `RESTORE_MENU` through `runGc` and clears it. It is dropped on a viewer key, a pointer over a menu or a menu call (`userInput`, `mouseSelect`, `menuCall`), a viewer seek or chapter skip (`seekGraphics`; check in `player.ts` that both reach it, and drop there too if not), a title change, a playlist other than `menuToRestore.playlist` opening, and `stop`. The program opening the same playlist again keeps it. `Player.openAt` passes `hdmv.menu` to both calls and logs `menuRestoreOutcome()` when it settles (`deps.log`).

- [ ] **Step 1: tests.** Controller: a state read from one controller restores into a fresh one on the same display set (same PSR10, PSR11, enabled buttons; the overlay operations equal the first's after its in-effect ended); each fit failure returns -1 and leaves PSR10, PSR11 and the drawn page as `initMenu` left them; a restored page other than 0 starts the user timeout. Navigator: restore on a preloaded sub-path always-on menu (`subPathIg` in `tests/helpers/synthetic-disc.ts`), including a preload that settles late; on a multiplexed set that arrives later in the playlist; on the second pass of a menu loop (the program's PLAY_PL of the same playlist); dropped by a key, a seek, a menu call and another playlist before the set; used once (a second display set starts at page 0 as today); a pop-up composition gets `unfit`; nothing happens with `igAsLibbluray`. Player: `openAt` with `menu` restores it; a place without `menu` behaves exactly as before (the existing resume tests unchanged).
- [ ] **Step 2:** run the three test files. Expected: FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** run them again, `npx vitest run tests/vm-trace`, `npm run devsite:model`, `npx vitest run tests/documentation.test.ts`, `npm run typecheck`. Expected: PASS, no golden changed.
- [ ] **Step 5:** commit `feat(engine): a resume brings an always-on menu back on its page with its buttons`.

### Task 3: The wire, the NAS and the save triggers

**Files:**
- Modify: `packages/nas/src/nas-api.ts` (`MenuState`, `PlaybackPlace.menu`)
- Modify: `server/src/playback-store.ts` (`isPlaybackPlace`)
- Modify: `src/ui/place-model.ts` (`buildPlace`, `resumeStart`)
- Modify: `packages/engine/src/controller/player-controller.ts` (`PlayerSnapshot.menuLayout`, `reduceEvent`)
- Modify: `src/ui/place-saver.ts` (`savesAtOnce`)
- Test: `server/src/playback-store.test.ts`, `src/ui/place-model.test.ts`, `packages/engine/src/controller/player-controller.test.ts`, `src/ui/place-saver.test.ts`

**Interfaces — Consumes:** `MenuState`, the `menuLayout` event (Task 1). **Produces:**

```ts
// nas-api.ts (structural copy of the engine's)
export interface MenuState { readonly v: number; readonly page: number; readonly pageVersion: number; readonly button: number; readonly enabled: readonly number[] }
// PlaybackPlace
readonly menu?: MenuState | null;
// PlayerSnapshot
/** The always-on menu's page and enabled buttons as a key (`"2:5,7,65535"`), or null: a change is saved at once. */
readonly menuLayout: string | null;
```

The NAS type takes `v: number` so a later version is stored; the player's `resumeStart` passes `menu` only when `v === 1`. Validator: absent or null, or `v` an integer 1 to 255, `page` and `pageVersion` integers 0 to 255, `button` 0 to 65535, `enabled` an array of at most 256 integers 0 to 65535. `savesAtOnce` adds: `menuActive` changed, or `menuLayout` changed.

- [ ] **Step 1: tests.** Store: absent, null, well-formed and `v: 2` accepted; each malformed field refused; a store built from the validator as it was before this change (copy the function into the test, as the `program` test did) keeps `menu` on `put` and `get`. Model: `buildPlace` copies `menu` from `PlaceState`; `resumeStart` copies `menu` into `hdmv` for `v: 1` and leaves it out for `v: 2` and for a `mode` other than `hdmv`. Reducer: `menuLayout` events set and clear the key. Saver: a `menuLayout` change and a `menuActive` change each write once at once; a snapshot change that only moves the selection (no layout change) writes nothing until the 10 s tick; a NAS disc's at-once write goes to the outbox, not the places store.
- [ ] **Step 2:** run `npx vitest run server/src/playback-store.test.ts src/ui/place-model.test.ts packages/engine/src/controller/player-controller.test.ts src/ui/place-saver.test.ts`. Expected: FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** run them again, `npm run devsite:model`, `npx vitest run tests/public-api.test.ts tests/documentation.test.ts`, `npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** commit `feat(nas): places carry an always-on menu's state, written at once when its page changes`.

### Task 4: End to end, documentation, changelog

**Files:**
- Modify: `tests/e2e/menus.spec.ts` (new test), `docs/playing-discs.md` (Resume), `docs/known-issues.md` (the resume entry under "NAS server and title library"), `docs/roadmap.md` ("HDMV resume, what is left"), `docs/superpowers/specs/2026-12-02-exact-hdmv-resume-design.md` (a pointer in its non-goals), `CHANGELOG.md`, `CLAUDE.md` (feature table row "Menus restored on resume (always-on menus)" → this spec)

- [ ] **Step 1: the E2E test** "an always-on menu comes back on the page it was left on" in `tests/e2e/menus.spec.ts`: open `fixtures/synthetic/disc-menu` at `/?telemetry=1&placemin=1` with `setFolder`; wait for `page 0 button 1`; press Down, then Enter on button B; wait for `page 1 button 3`; without pausing, wait for the place to be stored (poll the resume prompt after reopening, or the store through the page, whichever the existing resume test in `playback.spec.ts` uses), reload, reopen the folder, click **Resume at**; expect `page 1 button 3` within 15 s (the menu's display set is at the 10 s loop's start, so the restore comes when the program plays the loop again). Run `npm run build`, then `npx playwright test menus -g "comes back on the page" --project=chromium`. Expected: PASS; then the whole `menus.spec.ts` on chromium, firefox and webkit.
- [ ] **Step 2: documentation.** `docs/playing-discs.md`, after "The pop-up menu comes back closed.": "A menu that stays on screen comes back on the page and button you left it on." `docs/known-issues.md`: the resume entry's sentence on menus says what comes back (an always-on menu's page, selection and buttons, when they fit the disc's menu), what does not (the pop-up, open or closed; the buttons a menu call backed up; BD-J), and that a resume part-way into a menu loop shows the menu, on the saved page, when the loop next shows it. `docs/roadmap.md`: the item narrows to BD-J. The exact-resume spec's non-goal on always-on menus points to the new spec. `CHANGELOG.md` under Unreleased, Changed: "**Disc menus on resume:** a disc's menu that stays on screen comes back on the page and button you left it on; a pop-up menu still comes back closed." `CLAUDE.md`: the table row.
- [ ] **Step 3: gates.** `npm run typecheck`; `npm run devsite:model`; `npm test`; `npx vitest run tests/vm-trace tests/documentation.test.ts`; `npm run licence-check`. Expected: PASS, and `git status` shows no change under `tests/vm-trace/golden`.
- [ ] **Step 4:** commit `test(e2e): an always-on menu resumes on its page, with the documentation`.

## Self-review

- Spec coverage: 5.1 → Task 1 (and the NAS copy in Task 3); 5.2 reading → Task 1, writing at once → Tasks 1 and 3; 5.3 and 5.5 → Task 2; 5.4 → Task 2's restore steps; 5.6 cases → Task 2's tests and Review Focus 2 and 4; 5.7 → known issues in Task 4; 5.8 → Task 3; 5.9 → Task 4; section 6 → each task's Step 1 and Task 4's E2E.
- Every interface a task consumes is produced by an earlier task with the same name and shape (`MenuState`, `menuLayout`, `menuState`, `restoreMenu`, `menuRestoreOutcome`, `PlayerSnapshot.menuLayout`).
- No step edits a golden; Tasks 1, 2 and 4 run `tests/vm-trace` to show none moved.
- Pop-up menus appear only as cases that must yield nothing (Task 1's and Task 2's tests).
