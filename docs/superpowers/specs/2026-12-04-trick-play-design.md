# Fast forward, fast reverse and frame step

Audit item B10 of `docs/real-player-audit.md`, first stage.

## What a player does

Forward Play and Backward Play at a speed are user operations of the format, with masks of their own (`forwardPlay`,
`backwardPlay`). Every hardware player has fast forward and reverse in about five steps, slow motion, and frame
step while paused; at higher speeds a player shows I pictures in turn with no sound.

## Approaches

1. **A scan made of seeks** (chosen for this stage). Playback pauses and the player seeks, picture after picture,
   to where the speed has got to. It uses the seek every source already has (Blu-ray, DVD, HD DVD, encodes, the
   element path, the NAS), so nothing in the pipelines or the clock changes. It cannot play smoothly or with sound.
2. A clock that runs at a rate. Needed for slow motion and for a smooth 2x with sound; the clock follows the audio
   output today, so the output, the element path's sync and the presenter all have to learn rates. A second stage.
3. A reader of its own for I pictures from the EP map. Faster per picture than a seek, and one more reader for each
   source. Not needed while a seek shows several pictures a second.

## Design

**Protocol.** Commands `scan` (`direction`: `forward` or `backward`) and `frameStep`; event `scan` (`rate`: ±2 to
±32, 0 when it stops). `PlayerSnapshot.scanRate` follows the event. `PlayerController.fastForward`, `rewind` and
`frameStep` send the commands.

**The scan (`Player.startScan`, `scanTick`).** The first `scan` pauses playback and starts at twice the speed; the
same direction again doubles it up to 32 times, the other direction starts over. The engine steps the speed, so
two quick presses cannot ask for the same speed twice. While it runs, `tick` asks for the next picture once the
last has been shown for 150 ms (or was waited for 1.5 s without showing): the target is the anchor time plus the
rate times the wall-clock time since, at least half a second from the last picture. The speed over the playlist is
therefore the rate whatever a seek costs; a slow source shows fewer pictures. Each step is a viewer's seek: it
reports the seek to the navigator or the BD-J title and lands at the start of an item with `random_access_flag`,
from where the scan goes on.

**Ends.** Play ends the scan and plays from the picture on screen, whatever the pause masks say. Pause ends it on
the picture. A seek, a chapter skip, a title or menu call, an angle change and a new disc end it first. Near the
playlist's end the scan stops and the last tenth of a second plays, so the playlist ends as after normal play and
the disc's program goes on. At the start, playback goes on from 0. A new playlist ends it.

**Frame step.** While paused, a seek to just past the picture on screen (its time plus the seek tolerance), which
shows the next picture. Without a picture to go by (the element path), one frame period from the clock.

**Refusals.** `forwardPlay` or `backwardPlay` masked: refused with the usual notice (frame step counts as forward
play). During a still, and while nothing plays: nothing. A BD-J title whose key interest table asks for Fast
forward (bit 2, `VK_FAST_FWD`) or Rewind (bit 3, `VK_REWIND`) gets the key, as for the other playback keys.

**Page.** ⏪ and ⏩ beside Play, a ▮▶ button while paused, the speed shown beside the time; `<`, `>` and `.` on the
keyboard. After a mouse click the buttons give the focus back, so Space still plays or pauses.

## Second stage: slow motion and the step back

**Slow motion (`Player.startSlow`, `endSlow`).** Command `slow`; the `scan` event carries the rate (1/2 to 1/16).
`MasterClock.setRate` makes the wall clock run at a rate; the audio output always plays at 1, so slow motion plays
without sound: the session's audio is turned off, the session is re-read where the picture is (the picture stays
meanwhile) and plays against the wall clock at the rate. `slow` again halves the rate, down to a sixteenth, with no
re-read. Play ends it with a re-read that brings the sound back; Pause and a frame step end it paused, the same
way; a seek, a skip, a scan, an audio change and a new title or disc end it and re-read by themselves. The toggle
(Space, the Play button) is Play during slow motion. Refused where `forwardPlay` is masked and during a still.
On the element path (added 2026-12-04, after the first stage refused it with a notice) the clock block carries the
clock's rate as a fourth value, the engine publishes the wall clock as read while slow motion runs (the audio clock's
line has no steps to fit there), and the page plays the element at the rate times the sync's correction, no lower
than 0.0625, the least `playbackRate` Chrome takes.

**Step back.** `frameStep` with `back`: a seek half a tolerance after one frame period before the picture on
screen, which shows the picture before it when frame periods are even. Refused where `backwardPlay` is masked.

**Page.** While paused: ◀▮, ▮▶ and **Slow**; `,` and `/` on the keyboard; the speed as ×1/2. These buttons and the
speed of a scan sit in a strip above the bar's left end (`.transport-extra`), not in the bar's row: the row is
nearly full at 1280 px, and buttons that came and went with the pause made it wrap, which moved the menus.

## Seikou's own calls

- Pictures in turn at every speed, 2x included, with no sound.
- Speeds 2, 4, 8, 16 and 32; slow motion at 1/2, 1/4, 1/8 and 1/16, without sound.
- Play after a scan ignores the `pauseOff` mask: the pause was the player's own.
- The end of a playlist reached by fast forward ends it as normal play would.

## Tests

`packages/engine/src/player.test.ts` ("fast forward, reverse and frame step"), the controller and keyboard tests,
and `tests/e2e/playback.spec.ts` in three browsers.

## Not checked

A DVD, an HD DVD, an HDR disc on the element path, an encode, a NAS disc at a level, a BD-J title, a real disc.
