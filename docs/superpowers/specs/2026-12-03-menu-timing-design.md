# Menu timing

Audit items C1, C2, C6 and C9 of `docs/real-player-audit.md`: four places where an HDMV menu's timing followed
libbluray and not a player.

## What a player does

- **C9.** A display set is shown at the PTS of its interactive composition segment. Its segments arrive, and are
  decoded, ahead of that time.
- **C6.** An activated button shows its activated state before its commands run: its animation to the end, a single
  picture for one frame, and with a sound until the sound has ended.
- **C1.** At `selection_time_out_pts` the page's `default_activated_button_id_ref` is activated as if the viewer had
  pressed it. 0xFFFF names the selected button; a timeout of 0 means none.
- **C2.** At `composition_time_out_pts` the interactive composition is no longer valid and the menu goes.

Both timeouts exist only in a multiplexed stream (`stream_model` 0) and are stream times.

## Approaches

1. **In the graphics controller's `run`, behind `libbluray: false`, with the navigator keeping the times** (chosen).
   The controller already holds the page, the button states and the animation clock; the navigator already holds the
   playlist clock and the queue of graphics units. Each keeps what it has.
2. A separate timing layer between the navigator and the controller. It would have to repeat the controller's
   knowledge of pages and enabled buttons to activate one.
3. Changing the port unconditionally. Every vm-trace comparison with libbluray would move.

## Design

Everything here is off with `NavigatorDeps.igAsLibbluray` (`GraphicsControllerDeps.libbluray`), which every
libbluray comparison sets; the goldens do not change.

**Compositions at their PTS (navigator).** Units are still decoded when the clock reaches their DTS. A completed
display set of the main path goes on a pending list and is handed to the controller (`INIT_MENU`) when the clock
reaches the set's PTS. A seek and a reset drop the list. Preloaded sub-path menus are not timed and are shown as
before.

**The activated state (controller).** On Enter or a mouse activation the controller draws the activated state and
starts the sound as before, and keeps the button's commands in `activating`. A `nop` run hands them over once the
activated animation has ended and the later of one video frame and the sound's length (two seconds at most) has
passed. Until then keys and mouse moves are ignored, and the status keeps `ANIMATE` so the navigator keeps running
`nop`. After the commands the page is drawn once more, so a button that stays on the page returns to its selected
state. A reset or a page change drops the pending activation. The sound's length comes from `sound.bdmv` through
the `soundTicks` dependency. Auto-action buttons are unchanged.

**The timeouts (navigator and controller).** `PipelineUnit` and `IgUnit` carry the unit's PTS as the stream has it
(`streamPts`). When a set is shown, each timeout is placed on playlist time: the set's playlist time plus the 33-bit
distance from the set's stream PTS to the timeout. `tick` compares the clock with both. The selection timeout runs
the controller's `selectionTimeout`: the default activated button (the selected one for 0xFFFF) is selected and
activated through the same path as a key press, when it is an enabled button of the page and the menu is drawn. The
composition timeout runs `compositionTimeout`: the controller is reset, the menu closes and its page mask goes.

## Seikou's own calls

- The wait for an activated sound ends after two seconds, so a long sound cannot hold a menu.
- The composition timeout removes the menu at once, without the page's out-effect.
- A selection timeout that arrives while a pop-up menu is closed or a page effect runs is dropped, not retried.
- The clock is the playlist's, so a paused disc reaches no timeout.
- A link from a button (LINK_PI, LINK_MK) ends the button's commands, as a player does; libbluray runs on into what follows. Discs put another branch's commands after a link (a jump to the title for the case the link doesn't cover), and running them restarted the title after every chapter pick. `HdmvVmOptions.linkEnds`, on in the player and off in every libbluray comparison.

## Tests

`packages/engine/src/nav/navigator.test.ts`: a composition decoded early is shown at its PTS; commands wait a frame,
the sound, and no more than two seconds; no input while activating; the selection timeout with a named button, with
0xFFFF and with a button the page lacks; the composition timeout; a menu with no timeouts. `tests/vm-trace` is
unchanged.

## Not checked

No real disc with timeouts has been watched, and the synthetic discs carry none.
