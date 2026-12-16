# Menus restored on resume

Status: draft for the owner's approval.

## 1. Intent

A resume of an HDMV title puts back the registers and where the program was parked
(`2026-12-02-exact-hdmv-resume-design.md`), so the end of the episode and a menu call run as they would have. The
menu itself does not come back. A pop-up menu that was open when the viewer stopped comes back closed, and a menu
that stays on screen comes back on page 0 with its buttons as the disc first set them, whatever the program had
changed (`docs/roadmap.md`, "HDMV resume, what is left"; `docs/known-issues.md`, "Resume of an HDMV title is exact
only for places that hold the program's position").

The reason is that a place holds no state of the interactive graphics (IG). PSR10 (selected button) and PSR11 (menu
page) are saved with the other registers, but the first `INIT_MENU` after the playlist opens selects page 0 and
resets every button overlap group (`GraphicsController.selectPage` → `resetPageState`), so both are overwritten
before anyone sees them. Whether the pop-up is open (`popupVisible`) and which button each group shows
(`BogData.enabledButton`) are kept nowhere.

This document proposes saving that small piece of the graphics controller's state in the place, and putting it back
when the resumed playlist's menu is first shown.

## 2. Goals, non-goals, anti-goals

**Goals**

1. A place saved while a pop-up menu is open resumes with it open, on the same page, with the same buttons enabled and
   the same button selected.
2. A place saved while a menu that stays on screen (`ui_model` always-on) shows a page other than its first, or
   buttons a program enabled or disabled, resumes with that page and those buttons.
3. A place from an older build, and a place whose menu state no longer fits the disc's menu, resume exactly as today.

**Non-goals**

- BD-J titles. A BD-J menu is drawn by the disc's Java applications from their own heap, which cannot be saved
  (resume spec §3); a BD-J disc resumes at the playlist with BD-J off, and Menu boots it fresh. The real-player audit
  notes that hardware often has no resume on BD-J discs at all (PANA p.19). Nothing here changes that.
- DVDs, HD DVDs and Video CDs. A DVD's highlight state belongs to its own VM and navigator; it can follow later with
  the same shape if wanted.
- The state a menu call saves for a later RESUME (`GraphicsController.savedBogData`, section 5.7).
- Animation positions, effects in progress, a pending activation and the time left on the user timeout. They are
  restarted, not restored (section 5.4).
- Saving a place while a short menu loop plays. Which playlists make a place stays as the resume spec says (§6.2);
  question 3 asks whether that should change.

**Anti-goals**

- A resume that is worse than today's. A state that does not fit is dropped and the menu starts as it does now.
- A change to any libbluray comparison. `tests/vm-trace` goldens stay as they are.
- A menu that appears long after the resume, out of the blue (section 5.5).

## 3. Constraints

- **The libbluray goldens do not change.** Everything here is Seikou's own, beside the port, behind the switch every
  libbluray comparison already sets (`NavigatorDeps.igAsLibbluray`, `GraphicsControllerDeps.libbluray`). The restore is
  reached only through `Navigator.resumeTitle` and `launchPlaylist` from `Player.openAt`, which no comparison calls.
- **Older places still apply.** The new field is optional; a place without it resumes as today. A player from before
  this change ignores the field; a NAS from before keeps it untouched (`PlaybackStore.put` spreads the place it was
  sent, as it did for `program`).
- **A place applies only when the disc and playlist match.** That rule is unchanged (`resumeStart` in
  `src/ui/place-model.ts`, the place's key). The menu state is checked again against the composition the disc
  actually shows (section 5.3).
- **NAS places go through the pairing's outbox**, never the local `places` store (`place-saver.ts`). The menu state
  rides inside the place, so it follows whichever path the place takes; nothing new is stored anywhere else.
- Packages do not import `src/`; the shape is declared in `packages/engine/src/protocol.ts` and again structurally in
  `packages/nas/src/nas-api.ts`, as `ProgramPosition` is.

## 4. Approaches considered

1. **Save the controller's menu state in the place and restore it when the resumed playlist's display set is shown
   (recommended).** The state is five small fields and one short array. It is exact for every menu the controller can
   describe, it is checked against the composition before use, and it costs one optional field on the place. It
   cannot bring back state the place was saved without, nor a menu whose display set never arrives (section 5.5).
2. **Replay the keys that led there.** Record the menu keys since the playlist opened and send them again once the
   menu is up. The keys only mean something against the same page, the same enabled buttons and the same timing:
   button commands run in between (SET_BUTTON_PAGE, ENABLE_BUTTON, registers), timeouts fire, auto-action buttons
   activate, and a replayed Enter re-runs a button's commands (a chapter jump, a JUMP_TITLE) with effects the viewer
   never asked for twice. A wrong replay is silent. The exact-resume design rejected the same idea for the program for
   the same reasons.
3. **Restore only "pop-up open" and the selected button.** Smaller, but wrong whenever a program changed page (a
   chapter list on page 2, a set-up page): the selected button id would be looked for on page 0, where it may not
   exist or may be another button. It also does nothing for menus that stay on screen. Approach 1 costs barely more.
4. **Snapshot the whole controller and the menu plane.** Effects, animation indexes, timers and the drawn plane would
   all come back. Most of it is drawing state the controller recomputes from the composition in one render; saving
   pixels or effect positions would tie places to the exact decoder state and make the fit check impossible.

Recommendation: approach 1.

## 5. Design

### 5.1 What is saved

A new type in `packages/engine/src/protocol.ts`, re-declared in `packages/nas/src/nas-api.ts`:

```ts
/** The menu an HDMV title showed when a place was read, for a resume to show it again. */
interface MenuState {
  /** The shape's version; a player that doesn't know it ignores the whole state. */
  readonly v: 1;
  /** The composition's `ui_model`: 1 a pop-up menu, 0 a menu that stays on screen. */
  readonly uiModel: 0 | 1;
  /** A pop-up menu was open. Always false for `uiModel` 0. */
  readonly popup: boolean;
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
beside `program`. Absent and null mean the same: no menu to restore.

Size: a typical pop-up with one page of a few groups is about 90 bytes of JSON. The worst case, 256 groups (the
controller's `MAX_NUM_BOGS`), is under 2 KB, far inside the NAS's 256 KiB place limit (`PLACE_LIMIT_BYTES`).

The selection, composition and user timeouts, the animation frame and any effect are not saved (section 5.4).

### 5.2 When it is captured

A place is read in `Player.readPlace` every 10 s while a qualifying playlist plays and at once on a pause, a seek, a
track or shader change, a playlist change and a close (`place-saver.ts`, `savesAtOnce`, `flushNow`). The menu state is
read in the same call:

- `GraphicsController.menuState(): MenuState | null` (not in libbluray) reads `popupVisible`, PSR11, the page's
  version, PSR10 and `bogData[i].enabledButton` for the page's groups. It answers null when there is no complete
  display set, when the menu is not drawn, while a button's activation is pending (`activating`) or its commands are
  about to be redrawn after (`redrawAfterCommands`), and when there is nothing to restore: a pop-up that is closed,
  or a menu that stays on screen on page 0 with every group at its `defaultValidButton` and the button
  `findSelectedButtonId` would pick anyway.
- `Navigator.menuState()` passes it through only under an HDMV title whose program is parked
  (`HdmvVm.position()` is not null). While a button's commands run the VM is not parked, the place gets no position,
  and it gets no menu state either: a half-run command list is not something to resume into.
- `Player.readPlace` adds it to an `hdmv` place read from a running navigator. A place read from held registers
  (direct playback, no program) has none.

`place-saver.ts` should also save at once when `menuActive` changes in the snapshot, so a viewer who opens the pop-up
and closes the tab within 10 s is not resumed with it closed (question 4). Page and button changes inside an open
menu are caught by the next 10 s tick or the pause, as other state is.

`buildPlace` copies `menu` into the place and `resumeStart` copies it into `StartPoint.hdmv`, as both do for
`program`.

### 5.3 How it is restored

`Player.openAt` hands `start.hdmv.menu` to the navigator before `resumeTitle` (and before the `launchPlaylist`
fallback, which also runs on the place's registers). The navigator keeps it as `menuToRestore`, with the playlist time
the resume started at.

The menu cannot be restored when the playlist opens: the controller has no composition until a display set is decoded.
A preloaded (sub-path) menu is decoded in `initIgStream`, at the playlist's open or when the preload settles; a
multiplexed one when the clock reaches its display set (`decodeDueIg` → `presentIg`). Both end in the navigator's
`runGc('INIT_MENU')`. The restore hooks there: the first `INIT_MENU` of the resumed playlist while `menuToRestore` is
set runs `INIT_MENU` as today, then a new control, `restoreMenu` (a `GcCtrl` that only Seikou has, like
`updateMenu`), with the saved state. Either way `menuToRestore` is then cleared: one attempt only.

`restoreMenu` in the controller:

1. **Fit check.** The composition's `uiModel` equals the saved one; the page exists and its `version` equals
   `pageVersion`; it has exactly `enabled.length` groups; each saved entry is 0xFFFF or the id of a button in that
   group; `button` is 0xFFFF or one of the saved enabled buttons. Anything else: do nothing, and the menu stays as
   `INIT_MENU` left it, which is today's behaviour. The player logs which happened (`deps.log`), as it logs the
   resume's path.
2. For a pop-up with `popup` true, set `popupVisible`. A saved pop-up that was closed is never stored (section 5.2).
3. `selectPage(page, false)`, then drop the page's in-effects (`inEffects = null`): the menu appears at once, as
   `updateMenu` shows a page, without replaying an entrance the viewer already saw.
4. Write each group's `enabledButton` from `enabled`.
5. `selectButton(button)` when it is enabled on the page, else the button `findSelectedButtonId` picks.
6. `resetUserTimeout()`: the pop-up's user timeout starts again at its full duration.
7. `renderPage`. The status and the page's UO mask then go out through `runGc` as for any render: the `menu` and
   `popup` events, and `gcUoMask`.

No sound plays and no command runs. PSR10 and PSR11 end up as they were saved, written by `selectPage` and
`selectButton` as usual.

### 5.4 What starts again rather than coming back

- **Animations** restart from their first frame (`animateIndx` 0), as on any page change.
- **The user timeout** of a pop-up (or of an always-on menu off page 0) starts at its full length. Saving the time left
  would mean saving a wall-clock deadline; the viewer had been away anyway.
- **The selection and composition timeouts** are placed on playlist time from the display set
  (`igSelectionAtUs`, `igCompositionAtUs`) exactly as today. A resume past a composition's timeout gets no menu, as a
  seek there would.
- **A pending activation** is never saved (section 5.2).

### 5.5 The menu's display set and the window for it

For a **preloaded** menu (2,344 of the owner's 2,550 discs measured on 2026-12-04, menus-updates spec), the display
set is there as soon as the preload settles, and the restore happens with the playlist's first picture or just after.

For a **multiplexed** menu the display set comes when playback reaches one. Discs that repeat their menu with
acquisition points bring it within a second or two. The measured discs mostly carry one epoch start at their clip's
start and nothing after (the `disc-menu` fixture's pop-up is the same), so a resume part-way into the clip has no menu
at all until the next clip, which known issues already records. A pop-up opening by itself twenty minutes later would
be a surprise, so `menuToRestore` is dropped, unused, when any of these comes first:

- 10 s of playlist time after the resume point pass with no `INIT_MENU`;
- the viewer presses a menu key, the pop-up key or moves the mouse over the menu, or calls a menu;
- a seek, a chapter skip, another play item opened by a link, another playlist or title;
- the navigator closes.

The 10 s is a builder's tuning value, chosen so that a repeating menu is caught and a one-off later display set is not.

### 5.6 The cases

- **Pop-up open over an episode.** The commonest case, and approach 1's main gain. With a preloaded pop-up it comes
  back open, on its page, with its button selected. Whether this is wanted is question 1.
- **Pop-up on a playlist launched from the library** (`ProgramPosition.launched`). The same: the program is parked
  behind the playlist, the pop-up works as under the title, and the state restores the same way.
- **A menu that stays on screen during a qualifying playlist.** Comes back on its page with its buttons. On the
  owner's library this is probably rare (an always-on menu on a playlist of five minutes or more); how rare was not
  measured.
- **The top menu.** A top menu loop is short, so it makes no place: stopping on the top menu keeps the episode's
  last place, and a resume goes back into the episode, not the menu. That stays so. A menu playlist of five minutes
  or more does qualify by length (`qualifies` in `place-model.ts` has no exception for menus); such a place resumes
  under the Top Menu or First Play title, the program parked at the menu's PLAY_PL, and today the menu comes back on
  page 0. With this design it comes back on the saved page with its buttons. Question 3 asks whether such places
  should exist at all.
- **A menu on a still.** A still play item holds the playlist, the clock stands, and the menu is shown when its display
  set is reached, as above. Stills are almost always on short menu playlists that make no place.
- **A playlist that changes composition from one play item to the next.** The state is applied to the first
  composition shown after the resume, which belongs to the play item the place's time falls in. A composition from a
  different item would normally fail the fit check.
- **Two menus with the same shape.** The fit check compares structure (page, version, groups, button ids), not
  content. A disc whose two menus have identical structure but different meaning could get the other menu's
  selection. Both would be menus of the same playlist at the same time, so this is theoretical.

### 5.7 What libbluray and the port do today

libbluray has no saved places: its state lives only for the open `BLURAY` handle. Its one menu memory is in-session.
A menu call during a playlist (with the movie object's resume intention flag) runs `bd_psr_save_state`, which copies
PSR4 to 8 into PSR36 to 40 and PSR10 to 12 into PSR42 to 44, and the graphics controller's PSR `save` handler copies
the shown page's enabled buttons into `saved_bog_data`. A RESUME runs `bd_psr_restore_state`, which copies the
backups back and emits `restore` events for PSR4 to 8 and 10 to 12 in order; the controller's PSR11 handler copies
the buttons back (`_restore_page_state`). The PSR8 event before it reopens the clip and runs `INIT_MENU`, which resets
the page; from reading the code, the PSR11 restore then comes after it, so for a preloaded menu the buttons survive.
This was read, not traced by a run.

The port has all of this (`RegisterFile.saveState` / `restoreState`, `GraphicsController.savePageState` /
`restorePageState`, the PSR `save` and `restore` events), and a place already carries PSR36 to 44 with the other
registers. It does not carry `savedBogData`, so a place saved under a long menu loop that a menu call started, and
resumed, gets the backed-up registers but not the backed-up buttons. That case needs a place on a menu playlist of
five minutes or more, a menu call before it, and a program that changed the episode's buttons; it is left out
(non-goals) and recorded in known issues.

What a hardware player does to a menu when it resumes after a stop could not be established. The audit's sources
describe Call and Resume within a session; none says whether a stopped player's resume reopens a pop-up.

### 5.8 The NAS and compatibility

- `server/src/playback-store.ts` `isPlaybackPlace` accepts an absent or null `menu`, and checks a present one's shape
  only: `v` an integer 1 to 255, `uiModel` 0 or 1, `popup` a boolean, `page` and `pageVersion` integers 0 to 255,
  `button` 0 to 65535, `enabled` an array of at most 256 integers 0 to 65535. A malformed one is refused like any
  malformed place. A `v` above 1 is accepted and stored, so a later player's state survives this NAS; a player that
  does not know the version ignores it.
- An older NAS stores the field untouched; confirm with a test on `PlaybackStore` as it was before the validator
  change, as was done for `program`.
- The local store (IndexedDB) keeps whatever the place holds; no migration.
- `src/ui/nas/wire-compat.ts` needs nothing: the field is optional in both directions.

### 5.9 Documentation

- `docs/known-issues.md`: rewrite the resume entry's last sentences to say what now comes back, what does not (the
  menu-call backup of section 5.7, a multiplexed menu with no display set near the resume point, BD-J), and the 10 s
  window.
- `docs/roadmap.md`: remove the item, or narrow it to BD-J.
- `2026-12-02-exact-hdmv-resume-design.md` non-goals: a pointer to this document.
- `CHANGELOG.md`, Unreleased: one line, for example "A disc's pop-up menu, if it was open when you stopped, is open
  again when you resume, on the same page."
- `docs/playing-discs.md` if it describes resume and menus.

## 6. Testing

- `graphics/graphics-controller.test.ts`: `menuState` is null with no composition, with a closed pop-up, with an
  always-on menu at its defaults, and while an activation is pending; set after SET_BUTTON_PAGE, ENABLE_BUTTON and
  DISABLE_BUTTON and with the pop-up open. Round trip: a state read from one controller and restored into a fresh one
  on the same display set gives the same PSR10, PSR11, enabled buttons, `popupVisible` and overlay operations (once
  the first controller's in-effect has finished). Each fit failure (ui model, page missing, version, group count,
  button not in its group, selection not enabled) leaves the controller as `INIT_MENU` left it.
- `nav/navigator.test.ts`: a resume with a state on a preloaded sub-path pop-up (the `subPathIg` builder in
  `tests/helpers/synthetic-disc.ts`) shows it open once the preload settles, including a preload that settles late;
  a multiplexed display set within 10 s is restored, one after 10 s is not; a key, a seek or a menu call before the
  display set drops the state; the state is used once only; with `igAsLibbluray` nothing is restored.
- `player.test.ts`: a place read with the pop-up open carries `menu` and `program`; opening at it reads the same
  `menu` back; a place read from held registers has none.
- `server/src/playback-store.test.ts`: absent, null, well-formed and future-version `menu` accepted; malformed
  refused; the old store keeps it.
- `src/ui/place-model.test.ts`: `buildPlace` and `resumeStart` carry `menu`. `place-saver` test: a `menuActive`
  change saves at once.
- **E2E**, `tests/e2e/menus.spec.ts` or `playback.spec.ts`: `fixtures/synthetic/disc-menu` with `?placemin=1`, so its
  10 s top-menu playlist (00001: always-on, two pages; button B on page 0 goes to page 1) makes a place. Move to page
  1, pause, reload, resume, and read `page 1 button 3` from the menu telemetry (`menuState` in `menus.spec.ts`) where
  today it reads `page 0 button 1`. The pop-up on that disc (title 1, playlist 00000) is multiplexed with one display
  set at the clip's start, so a part-way resume never shows it; the pop-up path is covered by unit tests rather than a
  fixture change.
- **Synthetic discs with menus:** `disc-menu` (always-on top menu with two pages; a one-button multiplexed pop-up on
  title 1) and `disc-mpeg2-menu` (an always-on menu on MPEG-2). No synthetic disc has a preloaded pop-up; the unit
  tests build one. A new fixture disc with a preloaded pop-up would give an E2E for goal 1; it is left to the builder,
  and must not be `disc-menu` or `disc-vm`, whose vm-trace goldens (`disc-menu.nav`, `.popup`, `.mouse`,
  `disc-vm.*`) would then change.
- **vm-trace:** unaffected. No comparison resumes from a place, and the restore is off with `igAsLibbluray`.

## 7. Left to the builder

- Whether `menuToRestore` is set by an argument to `resumeTitle` and `launchPlaylist` or by a separate setter before
  them.
- The 10 s window's exact value and where the playlist time is compared (`decodeDueIg` already runs each tick).
- Whether `MenuState` lists every group or only those that differ from their default. The full list is simpler to
  check; the difference list is smaller. Either fits the size limit easily.
- Doc comments and `public-api.txt` if `MenuState` becomes public through `PlaceState` (`npm run devsite:model` after
  package changes).
- A fixture with a preloaded pop-up, if the E2E for goal 1 is wanted.

## 8. Questions for the owner

1. **Should a resume open the pop-up menu again?** The exact-resume design recorded that a resume always starts with
   the pop-up closed, with your agreement; this would reverse it. Options: (a) open as it was saved; (b) always
   closed, as today, and only the menus that stay on screen are restored (most of the work disappears with it);
   (c) open only when the place was saved while paused, on the reading that a viewer who paused in the menu meant to
   come back to it, and closed when the tab was simply closed during playback. Cost: (a) and (c) are the same build,
   (c) adds one flag to the state. Recommendation: (a). It is what the roadmap item asks for, it is one key to close,
   and a stop with the pop-up open is most often a viewer choosing a chapter or a track who will want to finish.
2. **Is the menu that stays on screen worth restoring, given that no one has counted how often it happens?** Options:
   (a) build both kinds now (same mechanism, no extra cost beyond tests); (b) first measure, on the NAS's library, how
   many playlists of five minutes or more carry an always-on composition, then decide. Recommendation: (a); the
   measurement can still be run afterwards for the known-issues entry.
3. **Should a top-menu playlist of five minutes or more make a place at all?** Today it does, so such a disc can
   resume into its menu and appear in Continue watching as if it were an episode. Options: (a) leave it, and this
   design restores the menu's page there too; (b) exclude playlists played under the Top Menu and First Play titles
   from making places, as short loops already are. Cost of (b): a small change in `qualifies`, and a disc whose
   feature is played by First Play would need care. Recommendation: (a) for this design, and decide (b) separately if
   such a disc shows up.
4. **Save at once when a menu opens or closes?** Options: (a) yes, one extra place write per menu open or close (to the
   NAS through the outbox for NAS discs); (b) no, the 10 s tick and the pause catch it. Recommendation: (a): without
   it, a viewer who opens the pop-up and closes the tab within 10 s resumes with it closed.

## 9. What could not be determined

- What a hardware Blu-ray player does to an open pop-up or a changed menu page when it resumes after a stop. Neither
  the audit's sources nor libbluray say.
- How many of the owner's discs show an always-on menu during a playlist long enough to make a place.
- Whether libbluray's in-session restore of a page's buttons survives on the multiplexed path; section 5.7 is from
  reading `bluray.c` and `graphics_controller.c`, not from a trace.
- Whether any of the owner's discs carry two compositions of identical structure on one playlist (section 5.6).
