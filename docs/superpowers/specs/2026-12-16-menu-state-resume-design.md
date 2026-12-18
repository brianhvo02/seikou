# Menus restored on resume

Status: parked by the owner on 2026-12-16, not built. The design is approved as written and its plan is `docs/superpowers/plans/2026-12-16-menu-state-resume.md`; with pop-up menus always coming back closed, what is left (a long menu loop resuming on the page it was left on) was judged not worth its weight until a disc shows the need.

## 1. Intent

A resume of an HDMV title puts back the registers and where the program was parked
(`2026-12-02-exact-hdmv-resume-design.md`), so the end of the episode and a menu call run as they would have. The
menu itself does not come back: a menu that stays on screen (`ui_model` always-on) comes back on page 0 with its
buttons as the disc first set them, whatever page the viewer had reached and whatever buttons the program had enabled
or disabled (`docs/roadmap.md`, "HDMV resume, what is left"; `docs/known-issues.md`, "Resume of an HDMV title is
exact only for places that hold the program's position").

The reason is that a place holds no state of the interactive graphics (IG). PSR10 (selected button) and PSR11 (menu
page) are saved with the other registers, but the first `INIT_MENU` after the playlist opens selects page 0 and
resets every button overlap group (`GraphicsController.selectPage` → `resetPageState`), so both are overwritten
before anyone sees them. Which button each group shows (`BogData.enabledButton`) is kept nowhere.

This document saves that small piece of an always-on menu's state in the place, and puts it back when the resumed
playlist's menu is first shown. A pop-up menu keeps coming back closed, as the owner decided (section 8).

### 1.1 What this is worth

The gain is narrow, and the document says so. A place is made only by a qualifying playlist (resume spec §6.2: the one
the viewer launched, the disc's main title, or any playlist of five minutes or more). An always-on menu is shown during
such a playlist in two cases:

- **A long menu loop.** A top menu or a sub-menu whose background playlist runs five minutes or more qualifies by
  length (`qualifies` in `src/ui/place-model.ts` has no exception for menus; the owner left that as it is). Today a
  resume there brings the menu back on page 0. With this design it comes back on the page and button it was left on:
  the chapter list on its third page, the set-up page, the episode list of the second disc.
- **An always-on menu over a feature.** Rare, and not counted on the owner's library.

A short menu loop makes no place, so stopping on an ordinary top menu still resumes into the episode before it. That
is unchanged.

## 2. Goals, non-goals, anti-goals

**Goals**

1. A place saved while an always-on menu shows a page other than its first, a button other than the one the page would
   select, or buttons a program enabled or disabled, resumes with that page, that selected button and those buttons.
2. A stop right after the menu's page or buttons change is remembered: the place is written at once, at the cost of
   one small write per such change, not one per arrow key (section 5.2).
3. A place from an older build, and a place whose menu state no longer fits the disc's menu, resume exactly as today.

**Non-goals**

- **Pop-up menus.** A pop-up always comes back closed on resume. Nothing about a pop-up is saved: a place saved while
  the playlist's composition is a pop-up one (open or closed) carries no menu state, and the pop-up starts as
  `INIT_MENU` leaves it.
- BD-J titles. A BD-J menu is drawn by the disc's Java applications from their own heap, which cannot be saved
  (resume spec §3); a BD-J disc resumes at the playlist with BD-J off. The real-player audit notes that hardware often
  has no resume on BD-J discs at all (PANA p.19).
- DVDs, HD DVDs and Video CDs.
- The state a menu call saves for a later RESUME (`GraphicsController.savedBogData`, section 5.7).
- Animation positions, effects in progress, a pending activation and the time left on the user timeout (section 5.4).
- Which playlists make a place. A top-menu playlist of five minutes or more makes one, as today (section 8).

**Anti-goals**

- A resume that is worse than today's. A state that does not fit is dropped and the menu starts as it does now.
- A change to any libbluray comparison. `tests/vm-trace` goldens stay as they are.
- A place written for every arrow key pressed in a menu.

## 3. Constraints

- **The libbluray goldens do not change.** Everything here is Seikou's own, beside the port, behind the switch every
  libbluray comparison already sets (`NavigatorDeps.igAsLibbluray`, `GraphicsControllerDeps.libbluray`): with it set,
  no menu state is read, emitted or restored. The restore is reached only through `Navigator.resumeTitle` and
  `launchPlaylist` from `Player.openAt`, which no comparison calls.
- **Older places still apply.** The new field is optional; a place without it resumes as today. A player from before
  this change ignores the field; a NAS from before keeps it untouched (`PlaybackStore.put` spreads the place it was
  sent, as it did for `program`).
- **A place applies only when the disc and playlist match.** That rule is unchanged (`resumeStart`, the place's key).
  The menu state is checked again against the composition the disc actually shows (section 5.3).
- **NAS places go through the pairing's outbox**, never the local `places` store (`place-saver.ts`). The menu state
  rides inside the place and follows whichever path the place takes; nothing new is stored anywhere else.
- `packages/engine/src/protocol.ts` changes first; the shape is declared again structurally in
  `packages/nas/src/nas-api.ts`, as `ProgramPosition` is. Packages do not import `src/`.

## 4. Approaches considered

1. **Save the controller's menu state in the place and restore it when the resumed playlist's display set is shown
   (chosen).** A page, its version, a button and one short array. Exact for every always-on menu the controller can
   describe, checked against the composition before use, one optional field on the place.
2. **Replay the keys that led there.** The keys only mean something against the same page, the same enabled buttons
   and the same timing: button commands run in between, timeouts fire, auto-action buttons activate, and a replayed
   Enter re-runs a button's commands (a chapter jump, a JUMP_TITLE). A wrong replay is silent. The exact-resume
   design rejected the same idea for the program.
3. **Restore only the page and the selected button.** Smaller, but a program's ENABLE_BUTTON and DISABLE_BUTTON (a
   "continue" entry shown once something was watched, a greyed-out choice) would be lost, and the selected button
   could be one the program had disabled. The array of enabled buttons costs a few bytes more.
4. **Snapshot the whole controller and the menu plane.** Most of it is drawing state the controller recomputes in one
   render; saving pixels or effect positions would tie places to the decoder's state and make the fit check
   impossible.

## 5. Design

### 5.1 What is saved

A new type in `packages/engine/src/protocol.ts`, re-declared in `packages/nas/src/nas-api.ts`:

```ts
/** The always-on menu an HDMV title showed when a place was read, for a resume to show it again. */
interface MenuState {
  /** The shape's version; a player that doesn't know it ignores the whole state. */
  readonly v: 1;
  /** The page shown (PSR11) and its `page_version_number`. */
  readonly page: number;
  readonly pageVersion: number;
  /** The selected button (PSR10), 0xFFFF for none. */
  readonly button: number;
  /** Per button overlap group of the page, in order: the button it shows, 0xFFFF for none. */
  readonly enabled: readonly number[];
}
```

It travels as an optional `menu?: MenuState | null` on `PlaceState`, on `PlaybackPlace` and inside `StartPoint.hdmv`,
beside `program`. Absent and null mean the same: no menu to restore. There is no pop-up flag and no `ui_model` field:
only an always-on composition is ever saved, and the restore applies only to one.

Size: a page of a few groups is about 60 bytes of JSON; the worst case, 256 groups (`MAX_NUM_BOGS`), is under 2 KB,
far inside the NAS's 256 KiB place limit (`PLACE_LIMIT_BYTES`).

### 5.2 When it is captured, and when a place is written at once

**Reading.** A place is read in `Player.readPlace` every 10 s while a qualifying playlist plays and at once on a pause,
a seek, a track or shader change, a playlist change and a close (`place-saver.ts`). The menu state is read in the
same call:

- `GraphicsController.menuState(): MenuState | null` (not in libbluray) reads PSR11, the page's version, PSR10 and
  `bogData[i].enabledButton` for the page's groups. It answers null when there is no complete display set, when the
  composition is a pop-up one, when the menu is not drawn, while a button's activation is pending (`activating`) or
  is about to be redrawn (`redrawAfterCommands`), and when there is nothing to restore: page 0, every group at its
  `defaultValidButton`, and the button `findSelectedButtonId` would pick anyway.
- `Navigator.menuState()` passes it through only under an HDMV title whose program is parked (`HdmvVm.position()` is
  not null) and with `igAsLibbluray` off. While a button's commands run the place gets no position and no menu state:
  a half-run command list is not something to resume into.
- `Player.readPlace` adds it to an `hdmv` place read from a running navigator. A place read from held registers
  (direct playback, no program) has none.

**Writing at once.** The owner wants a stop right after a menu change remembered, at one small write per change. The
trigger is:

- a change of the menu's **layout**, its page or its enabled buttons, written at once;
- a change of `menuActive` (a menu shown or gone), written at once;
- a change of the **selected button** alone rides the periodic save, the pause and the close. Arrow keys move the
  selection; writing on each would be a write per key.

To let the page see the layout, the navigator emits `menuLayout` (page and enabled buttons, or null) whenever they
change, with `igAsLibbluray` off only; the player forwards it as an `EngineEvent`, and the controller's reducer keeps
it in the snapshot as `menuLayout`, a short string key (`"2:5,7,65535"`) or null. `savesAtOnce` in `place-saver.ts`
adds two conditions: `menuActive` changed, or `menuLayout` changed. A stop seconds after an arrow key may therefore
resume with the page right and the selection one key behind; a page change, the usual result of Enter in a menu, is
never lost. No debounce: a page change is a deliberate act, and a program that changes pages by itself in quick
succession is not known.

`buildPlace` copies `menu` into the place and `resumeStart` copies it into `StartPoint.hdmv`, as both do for
`program`.

### 5.3 How it is restored

`Player.openAt` hands `start.hdmv.menu` to the navigator with `resumeTitle` (and with the `launchPlaylist` fallback,
which also runs on the place's registers). The navigator keeps it as `menuToRestore` and the playlist it belongs to.

The menu cannot be restored when the playlist opens: the controller has no composition until a display set is decoded.
A preloaded (sub-path) menu is decoded in `initIgStream`, at the playlist's open or when the preload settles; a
multiplexed one when the clock reaches its display set (`decodeDueIg` → `presentIg`). Both end in the navigator's
`runGc('INIT_MENU')`. The restore hooks there: the first `INIT_MENU` while `menuToRestore` is set runs as today, then a
new control, `restoreMenu` (a `GcCtrl` only Seikou has, like `updateMenu`), with the saved state. Either way
`menuToRestore` is then cleared: one attempt only.

`restoreMenu` in the controller:

1. **Fit check.** The composition is always-on (`uiModel` 0); the page exists and its `version` equals `pageVersion`;
   it has exactly `enabled.length` groups; each saved entry is 0xFFFF or the id of a button in that group; `button` is
   0xFFFF or one of the saved enabled buttons. Anything else: do nothing, and the menu stays as `INIT_MENU` left it,
   today's behaviour. The player logs which happened (`deps.log`), as it logs the resume's path.
2. `selectPage(page, false)`, then drop the page's in-effects (`inEffects = null`): the page appears at once, as
   `updateMenu` shows one, without replaying an entrance the viewer already saw.
3. Write each group's `enabledButton` from `enabled`.
4. `selectButton(button)` when it is enabled on the page, else the button `findSelectedButtonId` picks.
5. `resetUserTimeout()`: a page other than 0 starts its user timeout again at its full length, and the disc returns
   to page 0 when it runs out, as it would have.
6. `renderPage`. The status and the page's UO mask go out through `runGc` as for any render.

No sound plays and no command runs. PSR10 and PSR11 end up as they were saved.

### 5.4 What starts again rather than coming back

- **Animations** restart from their first frame, as on any page change.
- **The user timeout** starts at its full length.
- **The selection and composition timeouts** are placed on playlist time from the display set exactly as today. A
  resume past a composition's timeout gets no menu, as a seek there would.
- **A pending activation** is never saved.

### 5.5 Waiting for the display set

A long menu loop usually carries its menu as one display set at the start of its clip (the menus-updates spec measured
one epoch start per clip and no acquisition point after it on the discs it scanned), and a resume part-way into the
loop shows no menu until the program plays the loop again. That is today's behaviour and stays so. `menuToRestore`
therefore waits for the first `INIT_MENU`, not for a fixed time: when the loop restarts and its display set is shown,
the saved page comes back. With pop-ups out of scope, a late restore cannot open a menu that would not have appeared
anyway; it only shows the saved page in place of page 0.

`menuToRestore` is dropped, unused, when any of these comes first:

- the viewer presses a menu key or the pop-up key, moves the pointer over a menu, or calls a menu;
- a seek or a chapter skip by the viewer;
- another playlist or another title starts. The program playing **the same playlist again** from its parked position
  (a menu loop's PLAY_PL, the next pass of the same loop) keeps it;
- the navigator closes.

### 5.6 The cases

- **A long top-menu loop, left on a later page.** The case this design is for. It resumes under the title the place
  names (often First Play or the Top Menu), the program parked at the loop's PLAY_PL; when the loop's display set is
  shown, the saved page and button come back.
- **An always-on menu over a feature or an episode.** The same mechanism; a launched playlist
  (`ProgramPosition.launched`) is no different.
- **A pop-up menu, open or closed, when the place was saved.** No menu state is saved; the pop-up comes back closed,
  as today.
- **A short top menu.** Makes no place; the resume goes to the episode before it, as today.
- **A menu on a still play item.** A still holds the playlist and the menu is shown when its display set is reached,
  as above. Stills are almost always on short menu playlists that make no place.
- **A playlist that changes composition from one play item to the next.** The state is applied to the first
  composition shown after the resume; one from another play item would normally fail the fit check.
- **Two menus of the same shape.** The fit check compares structure (page, version, groups, button ids), not content.
  Two such compositions would be menus of the same playlist at the same time, so this is theoretical.

### 5.7 What libbluray and the port do today

libbluray has no saved places; its state lives only for the open `BLURAY` handle. Its one menu memory is in-session.
A menu call during a playlist (with the movie object's resume intention flag) runs `bd_psr_save_state`, which copies
PSR4 to 8 into PSR36 to 40 and PSR10 to 12 into PSR42 to 44, and the graphics controller's PSR `save` handler copies
the shown page's enabled buttons into `saved_bog_data`. A RESUME runs `bd_psr_restore_state`, which copies the
backups back and emits `restore` events for PSR4 to 8 and 10 to 12 in order; the controller's PSR11 handler copies
the buttons back (`_restore_page_state`). The PSR8 event before it reopens the clip and runs `INIT_MENU`, which resets
the page; from reading the code, the PSR11 restore comes after it, so for a preloaded menu the buttons survive. This
was read, not traced by a run.

The port has all of this (`RegisterFile.saveState` / `restoreState`, `GraphicsController.savePageState` /
`restorePageState`), and a place already carries PSR36 to 44 with the other registers. It does not carry
`savedBogData`, so a place saved under a long menu loop that a menu call started, and resumed, gets the backed-up
registers but not the backed-up buttons. That case is left out and recorded in known issues.

What a hardware Blu-ray player does to a menu when it resumes after a stop could not be established. The audit's
sources describe Call and Resume within a session only.

### 5.8 The NAS and compatibility

- `server/src/playback-store.ts` `isPlaybackPlace` accepts an absent or null `menu`, and checks a present one's shape
  only: `v` an integer 1 to 255, `page` and `pageVersion` integers 0 to 255, `button` 0 to 65535, `enabled` an array
  of at most 256 integers 0 to 65535. A malformed one is refused like any malformed place. A `v` above 1 is stored, so
  a later player's state survives this NAS; a player that does not know the version ignores it.
- An older NAS stores the field untouched; a test on `PlaybackStore` as it was before the validator change shows it,
  as was done for `program`.
- The local store (IndexedDB) keeps whatever the place holds; no migration. `src/ui/nas/wire-compat.ts` needs nothing.

### 5.9 Documentation

- `docs/known-issues.md`: the resume entry says what now comes back (an always-on menu's page, selection and
  buttons), what does not (the pop-up, open or closed; the menu-call backup of section 5.7; BD-J), and that a resume
  part-way into a menu loop shows the menu when the loop next shows it.
- `docs/roadmap.md`: the item narrows to what is left (BD-J).
- `2026-12-02-exact-hdmv-resume-design.md` non-goals: a pointer to this document.
- `docs/playing-discs.md`, Resume: one sentence beside "The pop-up menu comes back closed."
- `CHANGELOG.md`, Unreleased: one line.

## 6. Testing

- `graphics/graphics-controller.test.ts`: `menuState` is null with no composition, for a pop-up composition (open or
  closed), at the defaults and while an activation is pending; set after SET_BUTTON_PAGE, ENABLE_BUTTON and
  DISABLE_BUTTON, and after a move to another button. Round trip: a state read from one controller and restored into
  a fresh one on the same display set gives the same PSR10, PSR11 and enabled buttons and the same overlay operations
  once the first's in-effect has ended. Each fit failure (pop-up composition, page missing, version, group count,
  button not in its group, selection not enabled) leaves the controller as `INIT_MENU` left it.
- `nav/navigator.test.ts`: a resume with a state restores on a preloaded sub-path menu (the `subPathIg` builder in
  `tests/helpers/synthetic-disc.ts`) and on a multiplexed one when its display set comes; the program replaying the
  same playlist keeps the state for the next pass; a key, a seek, a menu call or another playlist before the display
  set drops it; it is used once; `menuLayout` is emitted on a page change and an enable, not on a selection move; with
  `igAsLibbluray` nothing is read, emitted or restored.
- `player.test.ts`: a place read on a changed always-on menu carries `menu` with `program`; opening at it reads the
  same `menu` back; a place read with a pop-up open carries none.
- `server/src/playback-store.test.ts`, `src/ui/place-model.test.ts`, the saver's tests: the validator, the copy both
  ways, and the two at-once triggers (and no write on a selection move alone).
- **E2E.** `fixtures/synthetic/disc-menu` (`scripts/make-menu-disc.ts`) has the case: First Play loops playlist 00001,
  a 10 s top menu that is always-on with two pages; button B on page 0 runs SET_BUTTON_PAGE to page 1 with button C
  (id 3). With `?placemin=1` the loop makes a place. The test moves to page 1 and, without pausing, reloads and
  resumes; the menu telemetry (`menuState` in `tests/e2e/menus.spec.ts`) then reads `page 1 button 3` where today it
  reads `page 0 button 1`. It proves, in a real browser, the whole chain: the read in the engine, the at-once write on
  a page change, the local store, the resume, the wait for the loop's display set (the menu is set once, at the clip's
  start), and the restore. It does not prove the NAS path, which shares the saver and is covered by the store's and
  saver's unit tests. No new fixture is needed.
- **vm-trace:** unaffected; no comparison resumes from a place, and everything is off with `igAsLibbluray`.

## 7. Left to the builder

- Whether `menuToRestore` reaches the navigator as an argument of `resumeTitle` and `launchPlaylist` or through a
  setter before them (the plan picks the argument).
- Doc comments and `public-api.txt` if `MenuState` becomes public through `PlaceState` (`npm run devsite:model` after
  package changes).

## 8. Decided by the owner

On 2026-12-16:

1. **A pop-up menu always comes back closed on resume**, as agreed for the exact resume. Nothing about a pop-up is
   saved or restored.
2. **Menus that stay on screen are restored**: page, selected button and each group's enabled button, by the mechanism
   above.
3. **A place is written at once when the menu state it carries changes**, at one small write per change and not one
   per arrow key. The trigger chosen here (section 5.2): a page or enabled-button change and a `menuActive` change are
   written at once; a selection change rides the periodic save, the pause and the close.
4. **Whether a top-menu playlist of five minutes or more makes a place** is left as today, out of scope.

## 9. What could not be determined

- What a hardware Blu-ray player does to a menu's page when it resumes after a stop.
- How many of the owner's discs show an always-on menu during a playlist long enough to make a place: the value of
  this design on the owner's library is not measured.
- Whether libbluray's in-session restore of a page's buttons survives on the multiplexed path; section 5.7 is from
  reading `bluray.c` and `graphics_controller.c`, not from a trace.
