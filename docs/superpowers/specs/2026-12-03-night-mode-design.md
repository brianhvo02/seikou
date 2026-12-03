# Night mode

A device setting that makes a film comfortable at low volume: quiet speech comes up, loud effects come down.

## Why

A film's soundtrack is mixed for a cinema or a living room at full volume. Late at night, on a laptop or through a
wall, speech set to be heard leaves the action too loud, and action set to be bearable leaves speech too quiet.
Players and receivers answer with a "night" or "dynamic range" setting. Seikou has none.

## Goals

- One switch, **Night mode**, off by default, kept for the device like the Sound choice.
- It works on every audio the player decodes (Dolby, DTS, LPCM, the lossless formats, DVD audio, encodes), on stereo
  and surround output, with picture-in-picture sound mixed in.
- Picking it takes effect while playing, once the sound already buffered has played (up to about two seconds),
  easing in or out over 50 ms with no click and no re-read.
- Sound and picture stay in sync exactly as they are: the processing adds no delay.

## Not goals

- The streams' own dynamic range data (Dolby's compression words, TrueHD's). That is the audit's E6 and stays a
  separate item: a later "follow the disc" choice can sit beside this switch.
- Matching loudness between discs or tracks.
- A strength slider, per-disc choices, or a setting kept on the NAS. One fixed tuning first; a slider only if the
  owner asks after hearing it.

## Must not

- Pump audibly on music, or clip.
- Change anything when it is off: off is bit-for-bit today's output.

## Approaches

1. **Seikou's own compressor and a centre lift at the mix point (chosen).** Works on every codec, no decoder
   change, one behaviour to explain. It doesn't know the author's intent.
2. **The streams' own compression data.** What a player's DRC setting applies, but only Dolby and TrueHD tracks
   carry it, and it needs the audio WASM module rebuilt with new options. Nothing for DTS or LPCM.
3. **Both.** Most complete; twice the work and two behaviours.

The owner chose 1 on 2026-12-03, with 2 to follow under E6.

## Design

**Where.** `AudioWriter` (engine worker), which already mixes each decoded chunk to the output's channels and adds
the secondary audio before the ring. A new pure class, `NightMode` (`packages/engine/src/audio/night-mode.ts`),
holds the processing and its state; `AudioWriter` owns one and runs it when the mode is on.

**Order, per chunk.**

1. *Centre lift, before the downmix.* When the source has a centre channel (`FC`), it is raised by 4 dB and the
   `LFE` is lowered by 6 dB: in the mix matrix when the chunk is being downmixed, directly on those channels when it
   already has the output's layout. A source with no centre (stereo, mono) gets no lift.
2. *The existing mix and the secondary audio*, unchanged.
3. *Compressor, on the output channels.* One gain for all channels (so the image doesn't move), from the loudest
   channel's level, the LFE left out of the measurement. Threshold −26 dBFS, ratio 3:1 with a soft knee, attack
   10 ms, release 300 ms, then 8 dB of make-up gain.
4. *Limiter.* A ceiling at −1 dBFS with an immediate attack and 100 ms release, so the make-up gain can never clip.

No look-ahead, so no added delay. The numbers are a starting point: the owner listens and they are tuned once
before release.

**State.** The compressor's level follower carries across chunks. It is reset by `start()` (a seek, a new
playlist, a track change), so nothing of the old position bleeds in.

**Switching.** A new engine command, `setNightMode { on }`, in `protocol.ts`; `PlayerController` sends the saved
choice when the output starts and again on a pick. The change applies from the next chunk written, with the gain
moving at the compressor's own attack and release rates, so there is no step. Sound already in the ring plays as it
was.

**Setting.** `src/ui/night-mode.ts`, a small store like `audio-channels.ts`, key `bluray-web:night-mode`
(`on`/absent). The switch sits in the same menu as the Sound choice (`VideoOutputMenu`), under it. No keyboard
shortcut at first.

**Tests.** `NightMode` alone: off returns the same samples; a quiet tone comes out louder and a loud one quieter by
the amounts the curve gives; channels share one gain; the output never passes the ceiling on a full-scale burst;
a reset clears the follower; splitting the same input into different chunk sizes gives the same samples.
`AudioWriter`: the centre lift reaches a stereo downmix and a 5.1 pass-through; secondary audio is compressed with
the film; no change when off. Controller: the saved choice is sent at start and on a pick. A/V sync E2E runs
unchanged with the mode on (one added case).

**Documentation.** A paragraph in `docs/playing-discs.md` (audio section), a line in `CHANGELOG.md`, the roadmap
row, and a note on the audit's E6 that this is not the streams' data.

## Left to the builder

The compressor's exact detector (peak or short RMS) and knee width, within "no pumping on music"; the menu wording
beyond the name "Night mode".

## Calls made here, for the owner to check

- A device setting, not per disc and not per person.
- Fixed tuning, no slider.
- LFE lowered 6 dB in night mode.
- No keyboard shortcut.
