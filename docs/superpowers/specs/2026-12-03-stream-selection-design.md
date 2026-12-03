# Stream selection as a player does it

Status: built 2026-12-03. Audit entries D4 and B11 (`docs/real-player-audit.md`); it uses the capability registers
of `2026-12-03-honest-capabilities-design.md` (audit A4).

## Why

When a playlist starts, a player decides which audio stream (PSR1) and which subtitle stream (PSR2) play. libbluray's
version of that (`_update_stream_psr_by_lang`, `nav/stream-psrs.ts`) looks at the language only: a register that
names no stream of the play item is set to the first stream in the preferred language, else the first. It never asks
whether the player can play the stream, and it rewrites the subtitle display flag as it goes. So a disc could be
left on an audio stream Seikou cannot decode (the player then quietly played another one, and the disc's program
read a stream number that was not playing), and on a surround system a stereo stream could win over the surround one
in the same language.

## Goals

- PSR1 and PSR2 are set by the two procedures a player runs, as the format's public descriptions give them
  (Panasonic US7672570B2, "Procedure when playback condition is changed"), when a playlist starts and at every play
  item, for HDMV titles, BD-J titles and discs played from the title list.
- A register always names a stream that plays, or says none does.
- The viewer's pick of a stream that can't be played is ignored and the register keeps its value (B11).
- Whether subtitles are shown is a setting of the viewer's with an Auto choice, as on players, applied once as a
  playlist starts and never at a later play item.

## Non-goals

- A disc program's own `SetStream` and BD-J's stream selection: these still write the register as libbluray does,
  and the procedure at the next play item corrects a value that can't play. The patent runs the "change is
  requested" procedure for a menu button's command too, which would refuse a stream the playing item lacks; discs
  set a feature's stream while a menu's playlist plays, so this needs a player to check first (a lead in the audit).
- DVDs: their streams are chosen by the DVD navigator from SPRM 1 and 2.
- Re-running the procedures when a setting changes while a playlist plays (the patent does not).

## Anti-goals

- A disc with a stereo original and a surround dub starting on the dub because the viewer set no language (owner's
  ruling of 2026-11-16: Auto means the disc's own choice).
- A change to what libbluray's goldens compare.

## Approaches

- **Chosen: the procedures as a separate module with rules injected** (`nav/stream-procedures.ts`, `StreamRules`).
  The libbluray port (`playback-psrs.ts`) runs them when its context carries rules and keeps libbluray's code
  otherwise, as `keepAngle` and the TextST `additions` do. The player passes rules; the vm-trace harness and the BD-J
  replay don't (`PlayerDeps.streamSelection: 'libbluray'`).
- Rewriting `updateStreamPsrByLang` in place: rejected, every libbluray comparison would move.
- Correcting only in the player after libbluray's pick (as before, for unplayable audio): rejected, the program
  reads a register that does not say what plays.

## The procedures

Audio, PSR1 (`selectAudioStream`):

1. The play item has no audio streams: PSR1 is kept.
2. PSR1 names a stream of the play item that the player can play: kept.
3. Otherwise each stream is tested for (a) the player can play it, (b) its language is PSR16, (c) it is surround and
   the player has surround output for its codec (PSR15; a lossless stream counts with its core's bits, since the
   core plays in surround where the whole stream is not decoded). PSR1 becomes the first stream, in the table's
   order, with a+b+c, else a+b, else a+c, else a; with none playable, 0xFF.

"Can play" is the decoders' truth (`PLAYABLE_AUDIO`, a stream of the play item's own clip), not PSR15, which says
"not supported" for codecs whose core Seikou still plays.

**Departure (my call, from the owner's 2026-11-16 ruling):** with no preferred audio language (PSR16 at 0xFFFFFF,
the Auto preference, which a player's settings never are) condition (c) does not count and the first playable stream
is chosen.

Subtitles, PSR2's stream number (`selectSubtitleStream`):

1. No PG or text subtitle streams: kept.
2. It names a stream the player can show: kept.
3. Otherwise the first stream it can show in the language of PSR17, else the first it can show (PG and text rank
   alike); with none, 0xFFF.

"Can show" is what the Subtitles menu lists (`subtitlePlayable`): streams in the play item's clip, and text
subtitles and PG on sub-paths.

The procedures leave the display flag alone.

## Showing subtitles

A new disc preference, **Show subtitles**:

- **Auto** (the default; what a Panasonic player calls Auto): when a playlist starts and its subtitle stream had to
  be chosen (step 3) and a subtitle language is set, subtitles are shown if the chosen stream is in that language
  and the audio stream is not. With no subtitle language set, the flag is left alone.
- **As the disc sets** (an Oppo's Auto): the flag is only ever changed by the disc and the viewer.

A stream the disc or the viewer had already chosen keeps its flag in both. This is what libbluray's rule did in
effect at a playlist's first item; it no longer happens at later items.

It is stored with the other disc preferences as `subtitleDisplay: 'disc'`, and left out for Auto: a NAS server from
before the setting refuses a preferences body with a field it does not know, so an Auto save still goes through, and
a "disc" save stays on the device (pending) until the NAS is updated. The engine gets it in `setDiscPreferences`
(`PlayerSettings.subtitleDisplay`); no register holds it. It does not apply to encodes.

## The viewer's pick

The Audio menu already refused an unplayable stream. `PgStreamControl.select` now refuses a stream the player can't
show, leaving PSR2 as it was.

## Tests

`nav/stream-procedures.test.ts` (priorities, validity, the undefined values, the display setting, the register
updates with and without rules), `player.test.ts` (surround on a surround output, Auto keeps the first stream,
libbluray's choice on request, the Auto display setting from the title list), the preference through the server
store, the resolver and the dialog.
