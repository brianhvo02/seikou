# The navigation timer, Still Off and the masks

Status: built 2026-12-03. Audit entries B1, B3, B4, B5 and B8 (`docs/real-player-audit.md`).

## Why

Five places where the navigation did what libbluray does and not what a Blu-ray player does. libbluray stores the
navigation timer and never acts on it; it has no viewer's operation to release a still; at its default restriction
level it applies no user operation mask under a BD-J title; and it skips `random_access_flag`. Discs are authored
for players: a disc that sets a timer on a menu expects to be taken somewhere when it runs out, and a disc that
masks time search over its warnings expects the viewer to stay.

## Goals

- **The navigation timer (B1).** `SetNVTimer` starts a countdown of up to 300 s. PSR9 holds the seconds left; at 0
  the playlist stops and the timer's movie object runs from its start, like any object jump. A move to another title
  (the Top Menu and First Play included) stops the timer and sets PSR9 to 0.
- **Still Off (B3).** While a play item's still holds the picture, Play or Next releases it: playback goes on as it
  does when a time still runs out (the next play item, or the end of the playlist for the program). It works for
  timed and infinite stills, under HDMV and BD-J titles, and is refused where the disc masks `stillOff`.
- **Masks under BD-J (B4).** The viewer's pause, seek, chapter skip, audio, subtitle, angle and picture-in-picture
  controls are refused where the title's mask, the playlist's or the play item's forbids them, and the page is told
  the whole mask so its buttons grey out, as under an HDMV title.
- **What a mask covers (B5).** Play from a pause is checked against `pauseOff`. While the viewer has paused an HDMV
  title its menus take no keys, clicks or taps, and the player says so ("Disc menus don't respond while paused.
  Press Play first."). A menu call (Top Menu) still works. A disc's own commands are never checked against a mask.
- **`random_access_flag` (B8).** Both flags are parsed (`PlayItem.randomAccessFlag`, `Mpls.randomAccessFlag`, present
  only when set). A viewer's seek or chapter skip that lands in a flagged play item other than the one playing goes
  to that item's start. Seeks inside the playing item, and every jump the disc's program makes, are untouched.

## Non-goals

- Delivering Play, Pause and the other playback keys to a BD-J application that asks for them through its key
  interest table (audit F2). On a player those keys are not subject to the masks; here the operation is refused.
- The playlist-level flag: it is parsed and nothing acts on it, since the player has no way to enter a playlist
  anywhere but where the disc or a saved place puts it. A resume into a flagged playlist is left as it is.
- `chapterSearch`: the bit is parsed, and the player has no chapter-by-number control on a disc to check it on.
- DVDs: their own navigator has its own prohibitions.

## Anti-goals

- A change to anything the libbluray comparisons see. The timer and the live time register are off under
  `PlayerDeps.navigation: 'libbluray'` (`NavigatorDeps.navTimer`); the rest acts on the viewer's commands only,
  which no comparison sends.

## Approaches

1. **The timer inside the VM, checked from the navigator's tick** (chosen). libbluray already keeps the expiry in the
   VM and has an unused `_check_nv_timer`; `HdmvVm.checkNvTimer` is that function made to work, and
   `Navigator.tick` calls it. The saved program position already carries the seconds left, so a resume keeps the
   timer.
2. A timer owned by the player, outside the VM. It would duplicate the expiry the VM saves and restores.

For the masks under BD-J the choice was between a separate rule set for BD-J titles and one check for both kinds
of title. One check (`Player.masked`: the navigator's mask or the BD-J host's) keeps every control on the same path.

## How

- `packages/engine/src/hdmv/vm.ts`: `checkNvTimer()` (PSR9 to the seconds left; at expiry PSR9 0, the playing object
  dropped, `jumpObject`), `cancelNvTimer()`.
- `packages/engine/src/nav/navigator.ts`: `tick` checks the timer for an HDMV title and un-suspends the program when
  it fires; `playTitleInternal` cancels it when the title number changes; `inStill` and `stillOff()`.
- `packages/engine/src/player.ts`: `masked(op)` and `refused(op)` for both title kinds; `stillOff()` (the HDMV
  navigator's still or the BD-J still); the `play` command (Pause Off from a pause, Still Off otherwise) and
  `nextChapter`; `viewerSeekTarget` for `seek` and the chapter skips; `menuIdleWhilePaused` for menu keys and
  pointer input; the BD-J mask event carries the whole mask.
- `protocol.ts`: the `still` event (a still began or stopped holding the picture). The controller keeps it as
  `PlayerSnapshot.stillHeld`; while it is set `togglePlay` sends Play and the control bar's button reads Play
  (greyed where `stillOff` is masked), so the one button releases a still.
- `protocol.ts`: the `programWait` event, kept as `PlayerSnapshot.programWaiting`: the disc's program waits on
  something of its own, a still held (HDMV, DVD or a BD-J title's play item) or a navigation timer counting (HDMV's
  through `HdmvVm.nvTimerPending`, a DVD title's SPRM 9), read through `DiscNavigator.waiting`. A host with no title
  picker reads it to tell a program that will go on by itself from one that is over; the site does not use it. A
  wait's beginning is sent before the `state` it goes with, its end after the `state` of what the program did next.
- Under a BD-J title the page is not told of the cursor, select, activate and pop-up masks: they have no effect
  there, and those keys go to the application.
- `packages/bdmv/src/mpls-parser.ts`: the two flags.

## The timer's clock

The timer counts wall-clock seconds, as libbluray's stored expiry does, and so runs on through a pause and a still.
Whether a player's timer stops while paused was not found (the audit's open point); a menu's timeout is its usual
use, where nothing is paused.

## Left open

- Whether the timer counts while paused.
- Whether Pause Off masked alone (with Pause On allowed) exists on a disc: a viewer who pauses there can't resume
  with Play, as on a player.
- The pop-up menu can't be opened while paused, since it is a menu like any other. This rests on one account of
  Pause On ("the Interactive Graphics function is not active"); if the owner's player opens a pop-up while paused,
  the pop-up key should be let through.
- Not watched on a real disc: no disc of the owner's is yet known to use the timer or to mask Still Off.

## Tests

`nav/navigator.test.ts` (the timer counting, firing once, stopping on a title change, and inert without the switch;
Still Off for timed and infinite stills), `player.test.ts` (Play and Next releasing a still, the `stillOff` and
`pauseOff` masks, menus idle while paused, seeks into a flagged play item), `packages/bdj/src/player-bdj.test.ts`
(masks refused and told to the page under BD-J, Still Off under BD-J), `packages/bdmv/src/mpls-parser.test.ts`.
