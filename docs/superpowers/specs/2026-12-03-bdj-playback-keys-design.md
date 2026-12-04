# Playback keys for a BD-J title (the key interest table)

Status: built 2026-12-03. Audit entry F2 (`docs/real-player-audit.md`); it completes B4 of
`2026-12-03-nav-timer-still-off-masks-design.md`.

## Why

A BD-J title's BDJO carries a key interest table: eleven bits, one per playback key of the remote (Play, Stop, Fast
forward, Rewind, Next, Previous, Pause, Still Off, and the secondary audio, secondary video and subtitle toggles).
On a player, in a title declared interactive, a key whose bit is set goes to the title's applications as a key
event; the player does not perform the operation and does not check its mask. libbluray only passes the table on
to its host and its Java side knows no such keys, so here Pause always paused and Next always skipped, and, once
the masks were applied under BD-J, a disc that masks Pause and pauses by itself on the key could not be paused.

## Goals

- Play, Pause, Next and Previous, and the picture-in-picture and secondary audio toggles, go to the title's
  applications when the title asked for them, as key pressed then key released (a remote's key makes no key typed
  event), in order with every other event Java gets.
- The masks do not apply to a key the title asked for, and the page keeps that key's control usable.
- A viewer is never left without a working control because of a disc's table: when no application receives the key
  (no listener registered for it and no focused scene), the player performs the operation itself, under the masks.

## Non-goals

- Stop, Fast forward and Rewind (the player has no such controls), a separate Still Off key (Play and Next do it)
  and the subtitle toggle (the Subtitles menu picks a stream; it has no plain on/off key).
- Sending press and release apart for the menu keys, and the colour keys (audit F3).

## Anti-goals

- Rebuilding the Java class library. libbluray's `Libbluray.processEvent` is not patched.
- A change to anything the libbluray comparisons see: they send no playback command.

## Approaches

1. **Give the key to `EventManager.receiveKeyEventN` directly** (chosen). It is the method `processEvent` calls for
   the keys it knows. The runtime starts a thread that calls `EventManager.getInstance()` and then
   `receiveKeyEventN(KEY_PRESSED, 0, code)` and `(KEY_RELEASED, 0, code)`; its boolean says whether a listener or the
   focused scene received the event. No jar changes.
2. Patch `processEvent` to map new key numbers, as the audit first proposed. It needs a patched libbluray jar that
   differs from the one the trace harness compares with, and a rebuild of the class library.

## How

- `packages/bdj/src/runtime.ts`: `playbackKey(code, taken)` queues the key with the events (`BDJ_PLAYBACK_KEY`);
  `pump` runs it on its own thread and reports the result.
- Wire (`bdj-types.ts`): `key` to the worker, `keyResult` back; `BdjSession.key(code)` resolves with the answer,
  false when the session stops first.
- `packages/bdj/src/player-host.ts`: keeps the table Java sets (`setKeyInterest`); `wantsKey(bit)` is true under a
  BD-J title whose index entry is interactive.
- `packages/engine/src/player.ts`: `bdjTakesKey` in front of `play`, `pause`, `nextChapter`, `prevChapter`,
  `setSecondaryVideo` and `setSecondaryAudio`. Java gets one second to answer; after that the key counts as taken,
  so the player never acts twice. The mask the page hears leaves out the operations of keys the title asked for.
- A pause the player made itself is the player's to end: Play after it goes straight to the player, not to Java
  (the program was never told of that pause). The page's own pause when it loses its audio output carries
  `system: true` and is never a key.

## Departure from a player

A player gives the key to the application and does nothing more, whether or not anything listens. Seikou performs
the operation when nothing received the key. A disc whose table asks for Pause but whose program ignores it then
pauses here and not on a player; the other way round would leave a viewer with a dead button if the delivery
itself were at fault.

## Left open

- Not watched on a real disc. A focused scene counts as having received the key even when it does nothing with it,
  as on a player: on such a disc Pause does nothing while its menu is up.
- Whether the table counts in a BD-J title not declared interactive (the account read says it does not).

## Tests

`packages/bdj/src/player-bdj.test.ts`, through the real Java worker: a key the title asked for reaches the menu
disc's focused scene and the player does not pause; a key nothing receives is carried out under the masks; a key
not asked for never goes to Java; the page's own pause and the Play after it are no keys.
