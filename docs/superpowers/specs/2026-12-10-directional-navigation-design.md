# Directional navigation

Date: 2026-12-10

## Why

Outside the player, Seikou's pages could only be worked with a pointer, a touch or the Tab key. On a TV the remote has a D-pad, OK and Back and nothing else; in the installed app and on a TV there are no browser buttons to go back or forward. The owner asked for both: the arrow keys on every page, for TV, remote and keyboard, and on-screen back and forward arrows.

## Goals

- An arrow key moves the focus to the nearest control in that direction, on every page but the player. OK and Enter press it, as the browser already does.
- The remote's Back key goes back a page.
- Back and Forward are on screen on every page but the player.
- Pages need no changes to take part, and what already uses the arrow keys keeps them.

## Non-goals

- The player. Its arrows seek and work disc menus (`src/ui/keyboard.ts`), and it has its own Back button.
- Remembering the focus per page, or a focus trail. Going back focuses what `NasHistory.lastMove` already arranges.

## Design

**Moving the focus** (`src/ui/spatial-nav.ts`). `installSpatialNav(window, { enabled, onBack })` is installed once by `App`, with `enabled` false while a disc is open. On an arrow key it gathers the focusable controls that are shown (inside the last open dialog when there is one), and `nextBox` picks the one to move to: its centre past the focused one's along the arrow and reaching beyond its far edge, nearest by the gap along the arrow plus three times the gap across it, so what is straight ahead beats something nearer off to the side. With nothing focused the first arrow goes to the first control. When nothing lies that way the key is left alone and the page scrolls.

Keys left alone: one another handler took (`defaultPrevented`: the season tabs' Left and Right, an open menu's Up and Down), one with a modifier, one typed while composing text, and an arrow the focused control uses itself: a text box keeps Left and Right until the caret is at that end, a number or date box and a box with suggestions keep Up and Down, a slider and anything inside a `menu` or `[data-arrows="own"]` keep all four.

**No control may hold the arrows for good** (revised 2026-12-11 after a review: a remote has no Tab and no Escape, and the first rules trapped it in the theme switch, the quality list, a column of `select`s and the season tabs). So a radio, a checkbox and a closed `select` are moved over like buttons: the arrow is taken even when nothing lies that way (the browser would otherwise change the value), Enter picks a radio or ticks a box, and Enter opens a `select` (`showPicker`). A keyboard user loses arrow-to-select on a radio group and a closed `select`; Space and Enter still work.

**Only what is on screen takes the focus.** When the nearest control that way is out of view, or there is none, the key is left alone and the page scrolls; the next press finds the control. With nothing focused the first arrow goes to the first control on screen (the last, going up), never to the top of the document. A heading the page focused (`tabIndex = -1`) is measured from like a control.

`BrowserBack`, `GoBack` and `XF86Back` close an open dialog (an Escape key event sent to it), else call `onBack`, which is `history.back(null)`; they work in the player too, where the arrows are the player's.

**Back and Forward** (`src/ui/HistoryArrows.tsx`). `NasHistory` already counts the entries behind (`depth`). It now also keeps the deepest entry it knows (`top`: the depth of the last push, raised by a pop that lands deeper), so `canForward()` is `depth() < top` and `forward()` calls `history.forward()`. The pair sits beside the name in the top bar of the library and help pages (it was first a fixed pill at the bottom left, which covered page content, and moved on 2026-12-10), labelled "Go back" and "Go forward" so they never share a name with a page's own Back button, a button disabled when there is nowhere to go, and nothing at all until there is.

## Left open

- After a reload the entries ahead are not known, so Forward stays off until the next step back.
- A TV's colour and media keys do nothing outside the player.
- On a long page with a pinned list of links (the help pages), an arrow pressed with nothing focused goes to that list before the page scrolls.
