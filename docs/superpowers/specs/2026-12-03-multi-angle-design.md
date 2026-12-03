# Blu-ray multi-angle

Status: design, 2026-12-03. The owner asked for it "for completion of the spec", to "act how a Blu-ray player would",
and left the calls to the builder; the calls are listed under Decisions for the owner to check.

## Why

A play item of a Blu-ray playlist can carry up to nine camera angles: one clip per angle, all with the same IN and OUT
times and the same stream numbers. Until now the player read the angle fields and always played the first clip. One
disc of the owner's library has a playlist with two multi-angle items (220 disc images were not looked at), so this is
about being a complete player more than about a pressing need.

## Goals

1. A multi-angle item plays the clip of the selected angle; every other item plays as before.
2. The angle is selected three ways, as on a player: by the viewer (an Angle control, shown while a multi-angle item is
   on screen), by an HDMV program (SET_STREAM writes PSR3) and by BD-J (`AngleControl.selectAngle`).
3. Inside a multi-angle item the change is seamless where the disc allows it: reading leaves the clip at its next angle
   change point and joins the other angle's clip at the same time, with no gap or repeat.
4. PSR3 always holds the selected angle, a saved place keeps it, and a reopen (another quality level, another video
   path) keeps it.

Non-goals: DVD angles (roadmap), angles in encodes, a seamless change through the video element's buffer (below).

## What libbluray does, and where Seikou goes further

libbluray (commit `448f896`) has the navigation half only:

- `nav_set_angle` / `_fill_clip`: a title has one angle; an item with fewer angles plays its first clip. **Ported.**
- `bd_seamless_angle_change` and `_bd_read`: the change is made where reading is, at the next EP-map entry flagged
  `is_angle_change_point`, then `_clip_seek_time` in the new clip. **Ported** into the pipeline.
- `bd_select_angle` (BD-J's `selectAngleN`): sets the angle, writes PSR3 and reopens the current clip from its start.
- `_open_playlist` always opens at angle 0, so PSR3 is 1 after every playlist start. **Not kept for HDMV** (addition 5);
  kept for BD-J, whose Java stack opens the playlist through libbluray's own code.
- An HDMV SET_STREAM that names an angle only writes PSR3; libbluray raises `BD_EVENT_ANGLE` and leaves the switch to
  the application. Nothing in libbluray calls `bd_seamless_angle_change` by itself.

Seikou is the application as well as the library, so it makes the switch itself. These are deliberate additions, not
porting differences. The navigator's part (addition 5) is behind `NavigatorDeps.keepAngle`, on in the player and off
in every libbluray comparison, so the port's traces stay equal:

1. **A PSR3 write changes the angle that plays**, whoever made it (the VM, BD-J, the viewer).
2. **A change inside an item keeps the playing position.** libbluray's `bd_select_angle` restarts the play item's clip
   from its first packet; a player goes on at the same time in the other angle.
3. **Seamless or not is the disc's call**: seamless when the item's `is_seamless_angle` flag is set and its clip has an
   angle change point ahead, else a re-read at the current time (a brief refill, as an audio switch is).
4. **The viewer's control exists only while a multi-angle item is on screen** and only offers that item's angles.
5. **PSR3 follows a player's rules, not libbluray's.** The BD-ROM specification is not public; the rules are taken
   from Panasonic's patent US 7,912,352 B2 ("Playback apparatus, program and playback method", FIG. 31 to 33), which
   describes PSR3 with the format's own procedure names (US 7,672,570 B2, of the same family, has the same text):
   - PSR3 is used only inside a multi-angle play item. A playlist start, a play item boundary and the end of a
     multi-angle item do not change its value.
   - As a multi-angle item starts ("Procedure when playback condition is changed"): if the item has at least PSR3
     angles the value is kept, else PSR3 is set to 1.
   - A change to angle X while a multi-angle item plays ("Procedure when change is requested"): taken if the item has
     at least X angles, else PSR3 keeps its value. Outside a multi-angle item a program's write is stored as it is and
     checked when the next multi-angle item starts.

   A patent is evidence of the format, not the format: it was filed in 2004, before the specification was final. No
   BDA white paper or authoring manual found says anything about PSR3 (the BDA's 2005 white paper has no multi-angle
   or register section in its contents; its later editions could not be fetched).

## Design

- **Parsers** (`@seikou/bdmv`): `PlayItem` gains `angleStcIds`, `isSeamlessAngleChange` and `isDifferentAudios`;
  `angleClip(item, angle)` gives the clip and STC sequence an item plays at an angle (`_fill_clip`). `EpEntry` gains
  `angleChange` (the fine entry's `is_angle_change_point`). `M2tsReader` gains `endAt(spn)`, to end a read early at a
  packet nothing was handed out past, and the option `exactStart`, to drop the packets before `startSpn` in its
  aligned unit, so the two reads of a seamless change meet at one packet.
- **Pipeline** (`playback/pipeline.ts`): `PipelineConfig.angle` and `setAngle(angle, playheadUs)`, which answers `ok`
  or `restart`.
  - Not reading yet, or reading has not reached a multi-angle item: `ok`; the item is read at the new angle.
  - An item read to its end at another angle and still to be shown: `restart`.
  - The item being read plays another clip at the new angle: when it is seamless and has a change point at or after
    what was delivered, no further than `SEAMLESS_ANGLE_MAX_WAIT_US` (5 s) ahead of the playhead, the reader ends
    there (`endAt`) and the item is read on from that time in the new clip (`exactStart`, no PG lead, no
    `itemStarted`); otherwise `restart`. With no change point left and the item's end as near, the item ends in the
    angle it has.
  - A second change before the point is reached needs nothing: the angle is read when the point is reached.
- **Player**: the session holds the angle (0-based). It opens at a reopen's angle, else a saved place's, else PSR3,
  which a playlist start leaves alone. `syncAngles` checks PSR3 against a multi-angle item as it comes on screen and
  sets it to 1 when the item lacks that angle. A PSR3 change on the program's registers queues `applyAngle`, unless a
  multi-angle item is on screen and lacks the angle, in which case the old value is written back; the `selectAngle` command checks
  the item on screen, the angle and the `angleChange` user operation mask, writes PSR3 and applies. `applyAngle` asks
  the pipeline and, on `restart`, re-reads at the current time (`startAt(now, …, 'keep')`). Every angle's CLPI is
  loaded with the playlist's.
- **Protocol**: command `selectAngle { angle }` (1-based); event `angles { count, selected }`, sent when the play item
  on screen has another angle count and when the selection changes.
- **Page**: `PlayerSnapshot.angleCount` and `.angle`; `PlayerController.selectAngle` and `cycleAngle`; an **Angle n/m**
  button in the control bar while `angleCount > 1` (greyed out with the usual tip where the disc masks the change),
  the `G` key, and a short "Angle n of m" notice.
- **Quality levels**: nothing new. A level already carries every angle's clip, and its CLPI keeps the angle change
  flag on the entries it keeps.

## Approaches considered

1. **Re-read at the current time for every change.** Small, and what audio switching does, but never seamless: a
   player shows no break on a seamless multi-angle disc. Kept as the fallback.
2. **Change where reading is, at an angle change point (chosen).** libbluray's own method and a small change to the
   pipeline. Its cost is that the change shows only once the data read ahead has played, hence the 5 s bound and the
   fallback to approach 1.
3. **Change at the angle change point nearest the picture on screen**, discarding what was read past it (decoded
   frames, queued audio, the video element's buffered range). The only way to be seamless on the element path, whose
   read-ahead is 4 to 10 s, but it means a selective flush through every buffer of the session. Not built; known issue.

## Decisions for the owner to check

- PSR3's rules (addition 5) come from a patent, not from the specification or a player. A BD-J playlist start still
  sets PSR3 to 1 (libbluray's Java stack), and a BD-J program's out-of-range change is written back after the program
  saw the new value.
- The check of PSR3 against a multi-angle item is made when the item comes on screen, while reading runs ahead: an
  item read at an angle it lacks was read at its first, so nothing is re-read.
- `is_different_audios` is parsed and unused. Panasonic's WO2007119765A1 gives its meaning (the angles carry
  different sound) and nothing a player must do with it; an angle change here reads every stream from the new angle's
  clip from the change point, so different sound follows the picture either way.
- On the element path (HDR, or SDR that WebCodecs can't decode) a change is nearly always the brief refill, since the
  element holds more than 5 s; the owner's one multi-angle disc is such a disc.
- Packet positions reported to a program (chapter tracking, BD-J's positions) stay those of the first angle's clips,
  where libbluray recomputes them for the angle. Marks are found by time, so chapters are right at every angle.

## Tests

- Unit: parser fields; `M2tsReader.endAt` and `exactStart`; the pipeline's angle cases (first clip for a missing angle,
  seamless change with nothing lost or doubled, second change, each `restart` case); the player (events, seamless,
  non-seamless, an angle selected ahead of the item, a masked change); the controller and the key.
- Fixture `fixtures/synthetic/disc-angle` (`scripts/make-angle-disc.ts`): playlist 00000 with a seamless two-angle
  item between two single-angle ones, angle 2 being angle 1 without its colour; playlist 00001 the same, not seamless.
- E2E `tests/e2e/angle.spec.ts`: the Angle button appears in the multi-angle part, a change shows the other picture,
  and playback goes on.
