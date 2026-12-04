# Exact HDMV resume

Status: design, 2026-12-02. Approach chosen by the owner in conversation; this document awaits their approval.

## Why

Resuming an HDMV disc puts back the registers and the time, but only guesses where the disc's program was
(`Navigator.resumeTitle` searches the title's own movie object for a PLAY_PL of the playlist). On the owner's disc
the title's object jumps to another object before it plays the episode, so the guess failed: the episode played with
no program behind it, Top Menu did nothing and the registers were dropped. The owner wants a resume to continue
exactly where the disc's program was: when the episode ends, or a menu is called, the disc does what it would have
done had the viewer never left.

## What exists today

- A place (`PlaybackPlace`, `packages/nas/src/nas-api.ts`) holds `mode`, `title` (PSR4), all 128 `psrs` and the
  non-zero `gprs`. The engine reports them in `placeState` (`Player.readPlace`), and a resume hands them back in
  `StartPoint.hdmv` (`resumeStart` in `src/ui/place-model.ts`, `Player.openAt`).
- `Navigator.resumeTitle(title, playlist, at)` finds the first PLAY_PL, PLAY_PL_PI or PLAY_PL_PM in the title's own
  object whose operand is the playlist, parks the VM there (`HdmvVm.resumeInto`) and opens the playlist. When it
  finds none, `openAt` plays the playlist directly.
- A fix made just before this design (in the working tree, to be committed first) keeps that direct playback
  usable: the place's registers are held (`Player.heldRegs`), saved places keep them, and Top Menu or a title starts
  the program on them. This design builds on it; it stays as the last fallback.
- While a playlist plays, the VM (`packages/engine/src/hdmv/vm.ts`) runs nothing. Its whole position is: the
  playing object and pc (parked at the PLAY_PL that started the playlist), the suspended object and pc (what a
  RESUME goes back to after a menu call or CALL_OBJECT), the navigation timer (`nvTimer`) and the random state
  (`rand`). The backup registers a RESUME restores (PSR36 to 40, 42 to 44) are already in `psrs`, and
  `RegisterFile.load` writes them back.
- Places are saved only while a qualifying playlist plays, never on a full-screen menu (resume spec §6.2).

## Goals

1. A place saved after this change resumes with the VM in the same position it was saved in: same playing object and
   pc, same suspended object and pc, same random state, same navigation timer, same registers.
2. A place saved before this change (no position) resumes with a better guess than today: the search follows the
   title's jumps and calls.
3. Places from either side of the change keep working on either side: an older player ignores the position, an older
   NAS keeps it, a newer player accepts a place without it.

## Non-goals

- Saving a place while a full-screen menu shows, or resuming onto a menu. The owner chose "the episode with the
  program right behind it".
- BD-J discs (they resume with BD-J off, resume spec §6.3) and DVDs (their VM already resumes on its registers).
- Restoring the pop-up menu open. A resume always starts with the pop-up closed (owner agreed).
- Restoring which buttons the program enabled or disabled. Opening the pop-up selects page 0 and resets every
  button group to its default (`GraphicsController.selectPage` → `resetPageState`, as libbluray does), so with the
  pop-up closed there is nothing to restore. The page and selected-button PSRs (10, 11) are restored with the
  registers as today. An always-on menu shown during a qualifying playlist comes back in its default state.
- Replaying the session's key presses. Considered and rejected (Approaches).

## Anti-goals

- A resume must never be worse than today. A position that doesn't fit the disc is ignored, and the resume falls
  through to the search, then to direct playback on held registers.
- The libbluray comparisons must not change. Everything here is "not in libbluray" code beside the port, like
  `resumeTitle` and `resumeInto` today; `tests/vm-trace` goldens stay as they are.

## Approaches

1. **Save the position with the place (chosen).** Exact for every place saved after the change, including one saved
   on another device. Costs a small optional field on the place. Places from before have none.
2. **Follow the jumps (chosen as the fallback).** Save nothing; on resume, trace the title's program through its
   jumps and calls to the command that plays the playlist. Works for old places, and would have found the owner's
   disc. Still a guess: with two paths to the same playlist it takes the first, and it cannot bring back the
   suspended object, the timer or the random state.
3. **Replay the session (rejected).** Record every key since the disc opened and re-run the program from First Play
   on resume. In principle complete, but random numbers and timers must replay identically, a seek or a picker
   choice breaks the chain, long sessions make long logs, and a wrong replay is silent. Approach 1 reaches the same
   result by saving the answer.

The owner picked 1 with 2 as the fallback for places that have no position.

## Design

### The position

A new type in `packages/engine/src/protocol.ts`, re-declared structurally in `packages/nas/src/nas-api.ts` (the nas
package does not import the engine; follow how `PlaceState` and `PlaybackPlace` share shapes today):

```ts
/** Where an HDMV program was parked while its playlist played. */
interface ProgramPosition {
  /** The object and command (a PLAY_PL*) that started the playlist. */
  readonly playing: { readonly object: number; readonly pc: number };
  /** What a RESUME goes back to, or null. */
  readonly suspended: { readonly object: number; readonly pc: number } | null;
  /** The VM's 64-bit random state, in decimal. */
  readonly rand: string;
  /** The navigation timer: its movie object and the seconds left when saved, or null when unset. */
  readonly nvTimer: { readonly object: number; readonly remainingS: number } | null;
}
```

It travels as an optional `program?: ProgramPosition | null` on `PlaceState`, on `PlaybackPlace` and inside
`StartPoint.hdmv`. Absent and null mean the same: no position.

### Saving

- `HdmvVm.position(): ProgramPosition | null` returns the position only when the VM is parked on a playlist: no
  running object, no IG object, a playing object set. Otherwise null. Objects are reported by their index in
  `MovieObjects.objects`.
- `Navigator.programPosition()` passes it through when the title is an HDMV title; `Player.readPlace` adds it to an
  `hdmv` place read from a running navigator. A place read from held registers (direct playback) has none.
- `PlaceSaver` and `place-model.ts` carry `program` from `placeState` into the place and from the place into
  `resumeStart`'s `hdmv` start point, like `gprs`.

### Restoring

`Navigator.resumeTitle(title, playlist, at, program?)` tries, in order:

1. **The saved position**, when it fits the disc: both object indexes exist, both pcs are inside their objects, and
   the command at `playing` is a PLAY_PL, PLAY_PL_PI or PLAY_PL_PM. Its operand is not compared with the playlist: a
   register operand may have been changed by a button command since. `HdmvVm.restore(position)` (not in libbluray)
   sets the playing and suspended objects, the random state and the timer (expiry = now + `remainingS`), with no
   running object. The rest is as today: PSR4, the `title` event, the UO mask, open the playlist at `at`, INIT_MENU.
2. **The search, following jumps**, when there is no position or it doesn't fit. Starting at the title's object,
   look for the first PLAY_PL* that plays the playlist (as `findPlayPl` reads operands today, against the restored
   registers); when an object has none, continue into the objects its JUMP_OBJECT and CALL_OBJECT commands name
   (immediate or register operands), in command order, breadth first, each object visited once. Conditions are not
   evaluated. JUMP_TITLE and CALL_TITLE are not followed (another title's program is not this title's). The VM is
   parked at the match with no suspended object, as `resumeInto` does.
3. Neither: `resumeTitle` returns false, and `openAt` tries `launchPlaylist` on the place's registers: the first title
   (index order, then First Play) whose program plays the playlist is parked behind it, launched. Added 2026-12-04:
   a place saved during direct playback names the title it was resumed under and holds no position, so without this
   it resumed directly every time and the pop-up menu never came back.
4. No title's program plays it: `openAt` plays the playlist directly on held registers (the earlier fix).

The search reads a register operand's constant from the program (2026-12-04): for `MOVE r, #n` followed by
`PLAY_PL r`, the playlist is `n` whatever the register holds now (`Navigator.loadedBefore`: the last write to the
register before the command, in command order, when it is a MOVE of an immediate). Found on an owner's disc where
every title plays through one scratch register: the film's place was saved under another title, neither search
found it, and Top Menu on registers First Play never set ended with nothing playing. For that last part a Top Menu
call whose program ends idle on a navigator whose First Play never ran now runs First Play
(`NavigatorDeps.menuFallback`).

`Player.openAt` passes `start.hdmv.program` through and logs which of the three happened (`deps.log`).

### The NAS and compatibility

- `server/src/playback-store.ts` `isPlaybackPlace` accepts an absent or null `program` and checks a present one's
  shape (non-negative integers, `rand` a decimal string of at most 20 digits, `remainingS` 0 to 300). A malformed
  one is refused like any malformed place.
- An older NAS stores the field untouched (`put` spreads the place it was sent), so a new player against an old NAS
  still resumes exactly. Confirm with a test on `PlaybackStore` as it is before the validator changes.
- The local store (`place-store.ts`, IndexedDB) keeps whatever the place holds; no migration.
- An older player ignores `program` and resumes as it does today.

### Documentation

- `docs/known-issues.md`: rewrite "Resume of an HDMV title is an approximation" to say what is exact (places saved
  from this version on) and what remains approximate (older places, the pop-up closed, always-on menus' button
  state).
- Resume spec §6.3: a pointer to this document.
- `CHANGELOG.md`, Unreleased: one line in people's terms.
- The help pages if they describe resume and menus (check `docs/playing-discs.md`).

## Testing

- `vm.test.ts`: `position()` is null while running and in a button's command list, and set when parked;
  `restore()` then the playlist's end continues at pc + 1; a RESUME after `restore()` goes to the suspended object;
  RND after `restore()` gives the numbers the original VM would have given.
- `navigator.test.ts`: a position resumes a title whose own object never names the playlist; a position that
  doesn't fit falls to the search; the search follows JUMP_OBJECT and CALL_OBJECT, visits each object once and
  stops at loops; today's `resumeTitle` tests keep passing.
- `player.test.ts`: a place read mid-playlist carries `program`; opening with it lands in mode `hdmv` with the same
  position read back; the end of the resumed playlist runs the command after the PLAY_PL in the jumped-to object; a
  menu call then RESUME returns to the playlist. The tests added by the earlier fix keep passing (direct playback
  only when both steps fail).
- `playback-store.test.ts`: accepts absent, null and well-formed `program`; refuses malformed.
- `place-model.test.ts`: `resumeStart` carries `program`.
- No new E2E: the path is engine logic covered by unit tests; the existing resume E2E (`tests/e2e/nas.spec.ts`)
  must still pass.

## Left to the builder

- Whether `restore` replaces `resumeInto` or sits beside it.
- The exact home of the shared `ProgramPosition` shape and its doc comments (the documentation test applies).
- Examples and `public-api.txt` updates if any touched type is public (`npm run devsite:model` after package
  changes).
