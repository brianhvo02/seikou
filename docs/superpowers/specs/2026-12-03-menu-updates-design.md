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
2. Merging the new pages into the held composition page by page. The decoder already hands over whole
   compositions, so the controller only has to keep its page and selection across one: the same result with less.

## Design

**Repeated display sets.** The navigator remembers the composition it handed over (`igHeld`). A set of the main
path that is an acquisition point, not an epoch start, with the same page ids and versions, is dropped when its
presentation time comes: no `INIT_MENU`, and the timeouts stay. Anything else is taken as before. A reset and the
composition timeout forget the held composition. Off with `igAsLibbluray`.

**Updates.** Any other set that arrives while a composition is held and is not an epoch start runs the controller's
`updateMenu` in place of `INIT_MENU`. The page on screen stays. When its `page_version_number` is the same, its
enabled buttons and selection stay and it is drawn again (its objects may be new). When the version changed, the
page's buttons go back to their defaults and the selected button is kept if it is still enabled, else the page's
default is selected; no in-effect plays. When the page is gone the menu starts over at page 0. Resetting a changed
page's enabled buttons is Seikou's own call: the sources say what PSR10 keeps and nothing about buttons a program
had enabled.

**Invalid moves.** In `GraphicsController.userInput`, a cursor move whose target is not the enabled button of a
button group on the page keeps the current button: nothing is drawn and no sound plays. Off with `libbluray`.

**SD planes.** `nav/plane-shape.ts` gives the `OverlayPlane` options by height: up to 576 lines, BT.601 and
`fitVideo` (the compositor stretches the plane over the video's display rectangle, as it does a DVD subpicture);
above, BT.709 and square pixels. The menu plane uses it except with `igAsLibbluray`; the PG plane always does.

## Not built: a seek clears a multiplexed menu (C4)

Clearing is right only when discs send the menu again after the start of a clip. The owner's library was measured
on 2026-12-04. Of 2,550 discs, 2,344 use preloaded menus (kept across a seek by any player) and 227 have a menu in
the video stream, almost always on a short menu clip (435 of the 515 clips looked at are under 30 seconds; 3 are 10
minutes or longer). A scan of 106 of those clips, the long ones included, found one display set in each: an epoch
start at the clip's start and no acquisition point after it. A menu cleared at a seek could not come back until the
clip starts again, so the menu is kept.

## Tests

`packages/engine/src/nav/navigator.test.ts` ("menus across updates"), `nav/plane-shape.test.ts`. `tests/vm-trace`
is unchanged.

## Not checked

No SD Blu-ray and no disc that repeats its menu has been watched.
