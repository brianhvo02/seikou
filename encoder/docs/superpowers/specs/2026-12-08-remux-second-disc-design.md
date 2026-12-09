# Encoder remux: a second disc's English tracks — Design

Date: 2026-12-08. Status: built. Follows `2026-12-07-remux-design.md` (§8 there).

## 1. Intent

The owner's remuxes take their picture from the Japanese Blu-ray and their English dub and English subtitles from the US Blu-ray of the same show. Today that merge is done by hand with other tools. This adds it to the encoder's remux: the Japanese episode's remux also carries the US disc's English audio and its English PGS, lined up to the Japanese picture, copied as they are.

The video of the two releases is the same footage from the same masters. The US one may add studio logos or credit cards at the start or end, may carry English credits in the opening and ending in place of the Japanese ones (same timing, different text), and usually has a lower bitrate. Rarely a US release comes from a different master (a broadcast version with censoring or cuts); that case is refused, not patched (§2).

The US set is usually split differently from the Japanese one (a 6-disc Japanese show can be a 2-disc US set), so the pairing is per episode, not per disc.

## 2. Goals, non-goals, anti-goals

Goals:

- A Japanese episode's remux also holds, from the US disc's episode with the same AniList show and episode number: its English audio (the dub) and its English PGS (full subtitles, and signs and songs).
- Found by matching the two discs' pictures, so the dub lines up to the frame whatever studio logos the US episode adds at either end and whatever its bitrate.
- The streams copied as they are (TrueHD, DTS-HD MA, AC-3 and so on), cut only on their own frame boundaries; LPCM as FLAC, as the first disc's.
- The owner's track order and names (§4), editable in Details like every other name.
- From the app and from the command line, on local discs and `nas:` discs, in the queue like any remux.

Non-goals:

- The US disc's video, its other-language streams, or its commentary (unless the owner ticks it in Details).
- Patching around a mid-episode difference (a cut scene, a recap trimmed): refused with a message naming where it differs.
- AV1 encodes with the dub. Encodes stay as they are; this is the remux only.
- A third disc.

Anti-goals (a failure even if it runs):

- A dub that drifts from the picture, or that starts on the wrong frame.
- A remux silently without the dub when a US episode was paired (the owner believes it is there).
- Any re-encode of the US streams.
- Real titles or disc names in the repo.

## 3. Approaches

How the US episode's position against the Japanese one is found:

- **A. Match the pictures (chosen by the owner).** Decode both episodes' video at a tiny greyscale size, compare them, find the offset in frames, and check it holds through the episode. The pictures are what the two releases share exactly; this ignores the dub being different speech and sees silent logo cards. Costs one extra decode of each episode's video at a small size.
- B. Match the music and effects in the audio, reusing the helper's 16 kHz decode. Cheaper and closer to existing code, but it fails where the US mix differs, in quiet or dialogue-heavy stretches, and on silent logo cards.
- C. Both. Most certain, twice the work, and the audio adds little once the pictures agree.

Owner's note: US video often has a lower bitrate than the Japanese. At the fingerprint size (§5.3) compression detail averages away; frames are compared by closeness after their brightness is evened out.

## 4. What the remux holds

Track order and names (owner's decision; the source label in brackets):

1. `[JPBD] Video`
2. `[JPBD] Original Audio`: the Japanese disc's main audio
3. `[USBD] English Dub`: the US disc's English audio
4. The Japanese disc's commentaries, kept: `[JPBD] Cast Commentary`, `[JPBD] Staff Commentary` (§5.2)
5. The fansub ASS tracks with their fonts, as today
6. The US disc's English PGS: `[USBD] Full Subtitles`, `[USBD] Signs & Songs`
7. The Japanese disc's PGS: `[JPBD] Subtitles`

Names come from each disc's **release label** (`JPBD`, `USBD`, §5.1), written `[<label>] <name>`: `Video`; `Original Audio` for the first disc's first audio stream; `English Dub` for the second disc's English audio; `Subtitles` for a disc's only PGS stream of a language; and for two PGS streams of one language on the second disc `Full Subtitles` and `Signs & Songs`. Commentary names are in §5.2. They are defaults: a name the owner typed in Details wins. Records save every name, defaults included, and don't record which the owner edited, so a saved name equal to the old default (`Video`, the stream's language name such as `Japanese`, `<Language> (disc)`) counts as untyped and takes the label name; anything else is kept. (My call.) A disc with no label keeps today's names (`Video`, the record's audio names, `<Language> (disc)` PGS), so remuxes without a second disc are unchanged.

Position of the commentaries (my call): after the English dub, so the two ways to watch the episode come first and the commentaries after.

Flags (my call): the first Japanese audio is default, as today; the English audio is never default. Languages are tagged from the disc's stream entries. The signs-and-songs PGS track is marked forced (§5.2 says how it is told apart).

## 5. How it works

### 5.1 Release labels and pairing

- **Release label.** A disc gets a short label the owner types once on its Episodes page (`JPBD`, `USBD`; letters and digits, up to 8), stored once per disc (not per playlist) beside the disc's episode info. It names its tracks (§4) and says which disc is which.
- **Episode ranges are saved.** Episode info today keys an episode by its first chapter only; the chapter ranges live in the subtitle record, which a US disc rarely has. Episode info gains the group ranges, written whenever the Episodes page saves. An older file without them is read as each titled chapter running to the next titled chapter or the playlist's end. (My call.)
- **Pairing.** The US disc is grouped on its Episodes page as any disc: chapter ranges into episodes, AniList title and episode number. When a disc's episode is remuxed, the encoder looks for an episode with the same AniList id and episode number on another disc that (a) has a release label different from this disc's, and (b) has English audio, while this disc's kept audio has none. So remuxing the US disc itself finds nothing (the Japanese disc has no English audio), and a second Japanese release (`JPUHD` beside `JPBD`) is never a candidate. The search covers every saved episode info in the data directory (`<data>/chapters/<discKey>/<playlist>.json`), local and `nas:` discs alike, through a small index rebuilt from those files (they are small). Extras are never paired, and are left out of the check that every episode of a run agrees (an extra's file name has no `Dual-Audio.`; the release folder keeps it). (My call on (b): it fixes the direction without a second setting.)
- **One candidate per disc.** A US disc often has a play-all playlist and one playlist per episode, both titled. Playlists of one disc count as one candidate; the one holding the most titled episodes wins (the play-all), as its clips are the same.
- Zero candidates: the remux is as today, no second disc. One: it is used. More than one (two US discs or editions hold the episode): the queue dialog asks which, and the choice is kept with the job and with the first disc's episode info (`secondChoices`, by the episode's first chapter), so the dialog offers it next time; a kept choice that is no longer a candidate is ignored, and an episode queued with none drops it.
- A disc with no label is never paired, either way. Labelling is the owner's opt-in.
- The remux profile gains a switch, **Add a second release's tracks** (default on), so a profile can make single-disc remuxes on purpose. (My call on the name.)
- **Pairing is fixed when the job is queued.** The job stores each episode's second disc (disc key and playlist), and its command line carries it as `--second <disc> --second-playlist <id>`. If at run time that disc can't be opened (not under a root), the episode fails with a message; it is never written without the dub. A queued job keeps its pairing, and with the NAS away the run waits for it rather than failing. It is never written without the dub. On the command line, pairing runs the same way for `nas:` second discs; a local one is named with `--second`, since the command line has no library roots. `--no-second` turns pairing off. (My call.)
- The queue dialog's name preview shows, per episode, where its English tracks come from (`USBD disc 1, episode 5`) or that none was found.

### 5.2 Which streams the second disc gives

- Audio from the second disc: its English audio streams. With several (a dub and a commentary), the first is ticked and the rest are listed unticked in Details.
- Audio from the first disc: every stream is kept, as today, its commentaries included (owner's decision). The first stream is the original audio; each further Japanese stream is a commentary. A disc's stream entries don't say whose commentary it is, so the defaults are `[JPBD] Cast Commentary` for the second stream and `[JPBD] Staff Commentary` for the third, with `[JPBD] Commentary 3` and so on after; the owner renames them in Details, once per playlist, when a disc has them the other way round. (My call: the owner says cast and staff are the usual two; the order is a guess the owner corrects.)
- PGS: the second disc's English PG streams, all ticked. With two, the one with far fewer display sets over the episode is signs and songs (named and marked forced); the other is full subtitles. The owner can swap or rename them in Details. (My call; Blu-ray marks forced captions per object, not per stream, so the count is the practical sign.)
- The record keeps the second disc's choices by language and position within that language (the first English audio, the second English PG stream), not by PID, because the episodes of one Japanese playlist can come from several US discs whose PIDs differ. A US disc whose streams don't have that shape (no English audio) is refused for that episode with a message.
- The record's Details gains rows for both discs' PGS (today PGS are not in Details): name, language and kept, in the order of §4.

### 5.3 Finding the offset (approach A)

For each paired episode:

1. **Fingerprints.** A new vspipe script decodes the episode's frames through BestSource as the encode does, resizes to 64×36 greyscale, and writes raw frames; Node reads them. Each frame's brightness is evened out (subtract its mean, scale by its spread). Both episodes, whole, once.
2. **Coarse offset.** The scene-change signal (the difference between each frame and the next) of the two episodes is cross-correlated; the peak gives the offset in whole frames. Scene changes survive bitrate, brightness and English credit text.
3. **Check.** The episode is split into windows (my call: about 60 s each). In each window the scene-change signals are aligned again on their own; the window agrees when its best offset is the episode's. Scene changes keep their timing under English credit text, so the opening and ending agree too; the frames' direct closeness is recorded beside each window but decides nothing. Windows in the first and last two minutes, where US logo cards sit, may disagree, and so may chapters the Episodes page names as the opening or ending (`Opening`, `OP`, `Ending`, `ED`, any case). Any other window that disagrees refuses the episode: "The US episode differs from the Japanese one around 12:40", naming the time. (My call: scene timing, not pixels, decides.)
4. **Edges.** At the start, US frames before the Japanese first frame (logos) are dropped; if the US episode starts later, its tracks begin later. At the end, anything past the Japanese episode's length is dropped.
5. **Refusals.** Different frame rates (a 29.97 interlaced US disc against a 23.976 Japanese), a picture that doesn't match anywhere (cropped or letterboxed differently, a different master), or a mid-episode difference. Each names the episode and the reason.

The result (offset, the windows' agreement, the trimmed lengths) is cached in the data directory per pair of episodes, so a retry or a second profile doesn't decode again, and shown on the job's page.

### 5.4 Cutting and writing

- The second disc's audio frames are timed from the US episode's first frame, then shifted by the offset; frames before 0 or past the Japanese episode's length are dropped, on the stream's own frame boundaries, as stage 2 cuts at an episode's start (TrueHD from a major sync, others whole frames). Matroska blocks carry their own times, so a track that starts later than 0 needs nothing new in the writer.
- LPCM on the US disc goes to FLAC, cut by samples, as the first disc's does.
- PGS display sets are timed the same way, keeping the rule that a track starts at an Epoch Start or Acquisition Point.
- The run order per episode: fetch (both discs' clips for a `nas:` disc), fingerprint and check, then remux. The fetch's room check counts both discs.
- A refused match fails that episode of the job with its message; episodes before it are kept, as with other per-episode refusals. Never a remux without the dub it was paired with.

### 5.5 The release name

The release name's `{audio}` token describes the first audio track today. When a remux carries a second disc's English audio, it becomes `Dual-Audio.` followed by that same description: `Lantern.Road.S02.1080p.BluRay.Remux.Dual-Audio.FLAC2.0.H.264-grp` (owner's decision, following thewiki.moe's naming guide and the usual form of dual-audio remux releases). The tail pattern is unchanged, and a remux without a second disc keeps today's name. Every episode of one job must agree: when some episodes have a second disc and others don't, the job is refused at queue time with the episodes named, so one release folder never holds two names. (My call.)

## 6. The app and the command line

- Episodes page: the disc's release label field.
- Remux profile: the second-release switch.
- Queue dialog: the per-episode source line in the preview; a picker when an episode has more than one candidate.
- Details: PGS rows for both discs; the second disc's audio rows; names default from the labels. The second disc's subtitle rows read "Automatic" until the owner sets them, because the page has no display-set counts when it loads (the run counts them).
- Job page: per episode, the line-up result (offset, logo trim) or the refusal.
- Command line: pairing runs the same way; `--second <disc> [--second-playlist <id>]` names the second disc, `--no-second` turns it off.

## 7. Constraints

As the remux design's §7: no ffmpeg or MKVToolNix; discs read with `@seikou/bdmv`, Matroska written with `@seikou/matroska`; VapourSynth with BestSource for decoding; the repo public, so fixtures use made-up names (Lantern Road) and synthetic discs; real-disc checks through `fixtures/local/` only.

## 8. Left to the builder

- The fingerprint script's exact resize and output format, and the raw-frame reader.
- The cross-correlation and window comparison's thresholds, measured on synthetic pairs and the owner's real discs.
- The episode index's shape and when it is rebuilt.
- Test fixtures (built: `fixtures/synthetic/disc-pair-jp`, `disc-pair-us` and `disc-pair-us-cut`, `scripts/make-remux-pair-discs.ts`; the audio is AC-3 and the episodes 300 s, because LPCM would not fit the size budget): a synthetic pair built from one source, the second with a logo card prepended, a lower bitrate, different text over the "opening", and an English audio track; and a pair with a cut in the middle for the refusal.

