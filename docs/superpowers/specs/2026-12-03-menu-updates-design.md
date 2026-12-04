# Menus across updates

Audit items C5, C7 and C8 of `docs/real-player-audit.md`, and why C4 is held back.

## What a player does

- **C5.** An acquisition point repeats the menu for a player that joined late. A player that already holds the
  composition takes only pages whose `page_version_number` rose and ignores the rest.
- **C7.** A move to a button id that is not valid leaves PSR10, the selected button, as it is.
- **C8.** A graphics plane has the video's size and matrix: a 720x480 or 720x576 plane has the video's non-square
  pixels and BT.601.
- **C4.** A seek discards a multiplexed interactive composition; display starts again from an epoch start or an
  acquisition point. A preloaded one is kept.

## Approaches

1. **Small rules where the state already is** (chosen): the repeat check in the navigator, which hands display sets
   to the controller; the move check in the controller's key handling; the plane's shape where planes are made.
2. Merging pages inside the controller for C5 (take only changed pages, keep the page and selection). Right in
   full, and larger: the controller's button state would have to survive a new composition. Left for later.

## Design

**Repeated display sets.** The navigator remembers the composition it handed over (`igHeld`). A set of the main
path that is an acquisition point, not an epoch start, with the same page ids and versions, is dropped when its
presentation time comes: no `INIT_MENU`, and the timeouts stay. Anything else is taken as before. A reset and the
composition timeout forget the held composition. Off with `igAsLibbluray`.

**Invalid moves.** In `GraphicsController.userInput`, a cursor move whose target is not the enabled button of a
button group on the page keeps the current button: nothing is drawn and no sound plays. Off with `libbluray`.

**SD planes.** `nav/plane-shape.ts` gives the `OverlayPlane` options by height: up to 576 lines, BT.601 and
`fitVideo` (the compositor stretches the plane over the video's display rectangle, as it does a DVD subpicture);
above, BT.709 and square pixels. The menu plane uses it except with `igAsLibbluray`; the PG plane always does.

## Held back: a seek clears a multiplexed menu (C4)

Clearing is right only when discs send the menu again after the start of a clip. A disc that sends its pop-up menu
once, at the clip's start, would lose it at every seek, and the player's re-reads at the current position (an
audio switch) would have to be told apart from seeks. No disc at hand shows which is common: the local HDMV disc's
menus are preloaded. It waits for a measurement of the library's multiplexed menus.

## Tests

`packages/engine/src/nav/navigator.test.ts` ("menus across updates"), `nav/plane-shape.test.ts`. `tests/vm-trace`
is unchanged.

## Not checked

No SD Blu-ray and no disc that repeats its menu has been watched.
