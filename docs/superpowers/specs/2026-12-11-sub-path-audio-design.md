# Audio on a sub-path

An audio stream of a playlist may be kept in a clip of its own, beside the main clip: a stream type 2 entry of the
play item's audio table, on a sub-path. A player has a second read buffer for it ("enables the supply of an Out-of-Mux
audio, Presentation Graphics (PG) and Interactive Graphics (IG) stream"). Seikou offered only the main path's audio
and listed the others as unplayable (audit E5).

## What is built

Audio on a **synchronous out-of-mux sub-path** (`mpls_sub_path_type` 5), which plays in step with the main path.

- **Selection.** `onSyncSubPath(entry, subPaths)` says whether an entry is such a stream; `audioEntryFor` answers for
  one when given the playlist's sub-paths, and `audioTracks` lists it as playable. The stream procedures' rule
  (`StreamRules.playableAudio`) counts it too, through a set of the disc's such entries gathered once per disc
  (the procedures hand over an entry alone), so a program's PSR1 naming it is kept. The default pick with no
  register and no language stays the first main-path stream (`chooseStreams`).
- **Reading.** `PlaybackPipeline` opens a second `M2tsReader` for each play item whose selected audio is on the
  sub-path (`openSubAudio`): the SubPlayItem playing at the item's start and its clip entry (`subPathPlace`, spec
  `2026-12-11-sub-path-places-design.md`), from the EP map entry at or before the clip's time there, with only the
  stream's PID. A unit's playlist time is the read's start plus its PTS past the clip time of that start. Where the
  sync fields place nothing, the sub play item the stream's id indexes is read on the main clip's own times.
- **In step.** Before a main read's units are handed on, the sub-path's audio is handed on up to the latest time
  that read covers plus half a second (`pumpSubAudio`), so audio always arrives before the picture it belongs to (the
  player fills audio that has not come by the time the video is well past it with silence). The main reader's
  back-pressure paces both. At the item's end the rest of its audio follows, up to the play item's end or the
  SubPlayItem's OUT time, and the clip is let go. An angle change keeps the second reader.
- **Clip information.** The player loads the CLPI of the clips such streams name when the playlist opens; one that
  can't be read is left out and its clip is read from its start. A clip whose file is missing gives an item without
  sound, never an error.

## Not built

- **A browsable slideshow's audio** (sub-path type 2). It runs on its own clock while the viewer turns the pictures,
  and repeats; the player's clock is the audio's, so this needs a second output path. Its tracks stay listed as
  unplayable.
- **Secondary audio on a sub-path of its own** (known issues, picture-in-picture).
- **Quality levels:** a NAS level carries one audio stream encoded on the server from the main clip, so at a level
  a sub-path track stays listed as unplayable; it is offered at Original.

## Checked by

Unit tests on a made-up disc: the same sound at the same playlist times as the stream in the mux, the audio never
far ahead of the video, a seek, other sub-path kinds giving nothing (`pipeline.test.ts`); the track list, the
switch and the sound at the output through a play item change (`player.test.ts`). No disc in the library is known to
carry audio on a sub-path.
