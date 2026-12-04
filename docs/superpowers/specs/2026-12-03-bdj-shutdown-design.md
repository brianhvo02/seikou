# A BD-J title's applications are stopped properly

Status: built 2026-12-03. Audit entry F1 (`docs/real-player-audit.md`).

## Why

When BD-J stopped (the viewer closed the disc, picked a playlist, or the disc moved to an HDMV title), Java was
halted where it stood and the worker ended. A player stops a title's applications through `destroyXlet` and waits
for them; a disc that writes its bookmark or settings there lost them here. libbluray does run the shutdown
(`_stop_bdj`, `bdj_close`); `BdjRuntime.stop`, the port of it, was only called by tests.

## Goals

- A stop of a session that keeps saved data first runs Java's shutdown: the stop event behind any queued events,
  then `Libbluray.shutdown`, which destroys every application of the title. Then the saved data is written.
- The shutdown is bounded (2 s, `SHUTDOWN_WAIT_MS`). After it Java is halted as before, so a hung disc costs two
  seconds and no more.
- The player does not wait: the menu disappears and the next thing starts at once, as before. Only the next BD-J
  boot of the same storage waits for the save (as it already did).
- Nothing Java does while shutting down reaches the player, which has left the title: playback calls and player
  register writes are answered in the worker as calls that did nothing. A general register's write is applied (a
  disc may leave a bookmark there).

## Non-goals

- A session without storage scopes (the scopes could not be read, or the stop comes before they load) is terminated
  at once, as before: nothing it writes would last.
- A BD-J title changing to another BD-J title: that stays inside Java, which already destroys the old title's
  applications.
- Waiting as long as a player may (tens of seconds have been reported).

## Approaches

1. **Run the shutdown in the worker's `stop`, answering Java's calls there** (chosen). The engine's session stays
   "stopped" from the first moment, so the rule that nothing a stopped session sends is acted on holds, with one
   exception it can check by itself (a general register's write).
2. Keep the engine's session and host alive through the shutdown. Java's last playback calls would then need
   filtering against a player that has already started something else.

## How

- `packages/bdj/src/bdj-worker.ts`: `stop` sets `closing`, releases the calls still waiting for the engine, runs
  `BdjRuntime.stop(SHUTDOWN_WAIT_MS)`, halts, saves the scopes and answers `stopped`. `closingAnswer` gives each call
  the value of one that did nothing and posts a general register's `writeReg` without waiting.
- `packages/bdj/src/session.ts`: while it waits for `stopped` it applies such a write through the host and sends no
  reply. `STOP_SAVE_WAIT_MS` is 5 s (the shutdown's 2 s and the save's 3 s).

## What changes on disc

libbluray's shutdown removes an application's empty directories under `/persistent` and `/buda`; those removals are
saved like any other change.

## Left open

- No synthetic disc writes anything in `destroyXlet`, so the tests show that the applications are destroyed and
  that a write made then would be saved, not a disc doing it. Not watched on a real disc.
- libbluray's action queue logs "Callback timeout" during the shutdown when its watchdog is woken early; it is
  libbluray's own message and no time has run out.

## Tests

`packages/bdj/src/bdj-worker.test.ts` (the shutdown runs before `stopped`, the applications are destroyed, nothing
asks the engine), `session.test.ts` (a general register's write is applied without a reply, everything else is
ignored), `runtime.test.ts` (the bound holds while a thread spins; it was there already).
