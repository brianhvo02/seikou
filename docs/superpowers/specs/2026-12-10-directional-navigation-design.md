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

Keys left alone: one another handler took (`defaultPrevented`: the season tabs, open menus), one with a modifier, and an arrow the focused control uses itself: a text box keeps Left and Right, a `select` Up and Down, a slider, a radio and a number box all four, and anything inside a `menu`, `listbox`, `tablist`, `radiogroup` or `[data-arrows="own"]`.

`BrowserBack`, `GoBack` and `XF86Back` call `onBack`, which is `history.back(null)`.

**Back and Forward** (`src/ui/HistoryArrows.tsx`). `NasHistory` already counts the entries behind (`depth`). It now also keeps the deepest entry it knows (`top`: the depth of the last push, raised by a pop that lands deeper), so `canForward()` is `depth() < top` and `forward()` calls `history.forward()`. The pair sits beside the name in the top bar of the library and help pages (it was first a fixed pill at the bottom left, which covered page content, and moved on 2026-12-10), labelled "Go back" and "Go forward" so they never share a name with a page's own Back button, a button disabled when there is nowhere to go, and nothing at all until there is.

## Left open

- After a reload the entries ahead are not known, so Forward stays off until the next step back.
- A TV's colour and media keys do nothing outside the player.
