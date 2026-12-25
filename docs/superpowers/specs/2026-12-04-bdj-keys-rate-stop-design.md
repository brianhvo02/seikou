# BD-J keys, rates and a stop

Audit items F3, F4 and F6 of `docs/real-player-audit.md`.

## What a player does

- **F3.** A remote key makes a pressed event when it goes down and a released event when it comes up, and no
  typed event; the four colour keys are in the minimum key set.
- **F4.** A stopped JMF player returns to the prefetched state, and a start goes on from the current media time.
- **F6.** `setRate` returns the rate really set; only 1.0 is guaranteed.

## Approaches

1. **In the player and the host, with libbluray's Java untouched** (chosen). libbluray's Java already takes a key's
   flags (`BD_VK_KEY_PRESSED`, `_RELEASED`) and maps the colour keys; its handler already listens for
   `BDJ_EVENT_RATE`. Its `doStop` closes the playlist through the host, which can remember it. No jar is rebuilt.
2. Patching the class library (`Handler.doStop`, `BDHandler.doSetRate`). Cleaner for F4 and F6, and a rebuild of
   `@seikou/bdj-classlib` with its own goldens. Not needed for what the host can do.

## Design

Everything is off for the libbluray comparisons: the key path with `PlayerDeps.navigation: 'libbluray'`, the host's
part without `PlayerBdjHostDeps.asPlayer`.

**Keys.** The `menuKey` command carries `phase`: `press` or `release`. Under a BD-J title the player sends
`BDJ_EVENT_VK_KEY` with `BD_VK_KEY_PRESSED` for a press and `BD_VK_KEY_RELEASED` for a release, and for a key with
no phase (a tap on the on-screen remote) both, one after the other; never `BD_VK_KEY_TYPED`. A held key's repeats
are presses. Top Menu is a menu call on its press. A mouse click keeps its single event, from which Java makes
pressed, clicked and released. Under HDMV and DVD menus a release does nothing. `MenuKey` gains `red`, `green`,
`yellow` and `blue` (`BD_VK_RED` to `BD_VK_BLUE`, 403 to 406), sent to BD-J only. The page sends `press` on keydown
and `release` on keyup for menu keys, maps R, G, Y and B to the colours while a BD-J title runs, and shows four
colour buttons on the on-screen remote then.

**Rates.** A rate Java selects is played with what the player has (`Player.playedRate`, through the port): 0 holds
the picture; 1.5 and up is fast forward at the nearest of 2, 4, 8, 16 and 32 times; a negative rate is fast reverse
at the nearest of those; below 0.75 is slow motion at the nearest of a half to a sixteenth (normal speed on the
element path, which has no slow motion); anything else is normal speed. The program's own rate takes no key and asks
no mask. When the rate played is not the one asked, the host sends `BDJ_EVENT_RATE` with the one played after the
call, so the handler's rate and its `RateChangeEvent` end on the truth. The viewer's own fast forward, reverse and
slow motion under a BD-J title are announced the same way (added 2026-12-04, after the first version, which played
normal speed or held the picture only).

**A stop.** libbluray's `doStop` selects rate 0 and closes the playlist (`selectPlaylist(-1)`). The host remembers
the playlist and the 90 kHz playlist time reached. A seek while nothing is open moves that time (a start at a
media time). A `selectRate` with the start reason and no playlist open reopens the remembered playlist at the
time and plays. Any other playlist, a title change or a close forgets it.

## Seikou's own calls

- A tap on the on-screen remote is a press and a release at once.
- Between a stop and a start the picture is cleared, as after any closed playlist; what a player shows was not found.
- Java's fast rates show pictures in turn with no sound, as the viewer's fast forward does; none was tried on a real disc.

## Tests

`packages/bdj/src/player-bdj.test.ts` (keys pressed and released, phases, Top Menu, colour keys, "rates and a
stop, as a player"), `src/ui/keyboard.test.ts`. `tests/bdj` (the libbluray replay) is unchanged. On the two local
BD-J discs (`tests/e2e/local-bdj-menus.spec.ts`) arrows and Enter answer as before.
