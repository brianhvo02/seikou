# second/: a remux's second disc

A Japanese disc's remux can also take the English dub and English PGS of the same episode from a US disc. This area finds where an episode sits on the other discs, from what the owner saved on the Episodes page. The design is the remux second-disc spec (§5.1 for labels and pairing, §5.3 for the line-up).

## Uses

`plan/` (episode info with its saved groups, the release label store, the episode list syntax and episode plans), `pipeline/` (the video script's sources and slices, `ChainError`) and `@seikou/nas` (disc keys). Fingerprints need `vspipe` with BestSource.

## Concepts

- Episode index. `findEpisodeLocations` reads every `<data>/chapters/<disc key>/<playlist>.json` (five-digit names only, so the disc's `disc.json` label file is never read as a playlist) and answers each group whose first chapter is titled with the AniList entry and episode number asked for, on any disc but the one being remuxed. A group whose first chapter has an extra label is never answered. A file saved before groups were kept is read as each titled chapter running to the next, which needs the playlist's chapter count, so the caller supplies it; a null skips the file.
- Candidates. `titledEpisodes` is how many episodes a playlist titles, so the caller can take a disc's play-all playlist over its single-episode ones.
- Fingerprints. `fingerprintEpisode` runs `buildFingerprintScript` (the remux's own sources, slices and joins, then a bilinear resize to 64×36 `GRAY8`) through `vspipe` and reads its raw output 2304 bytes a frame. Each frame has its mean subtracted and is divided by its standard deviation, so brightness and contrast don't count; a frame whose spread is under one level is flat and stays all zeros, so black frames' dither doesn't become noise. The values are kept as signed bytes, times `FINGERPRINT_SCALE` (32) and clamped at ±127, about four standard deviations: on the pair fixtures the offsets, windows and refusal are the same as with 32-bit floats. All frames are kept, in one buffer of 2304 bytes a frame: about 17 MB for a 5-minute episode (measured), 80 MB for a 24-minute one, two held at once during a line-up. An episode over `MAX_LINE_UP_MS` (3 hours, about 600 MB at 23.976) is refused before decoding (`checkLineUpLength`, `too-long`: `The episode is too long to line up (over 3 hours).`). An abort while the script is being written stops vspipe as it starts.
- Scene signal. Per frame, the mean absolute difference of its fingerprint from the previous frame's. Cuts stand out (about 1.1 on the fixtures) from stills (0.002 there).
- Coarse offset. The lag, from 30 s with the second episode starting later to 5 minutes with it starting earlier, that maximises the normalised (Pearson) correlation of the two scene signals over their overlap, with at least half the shorter episode overlapping. It's a direct search, with prefix sums for each overlap's mean and variance. A peak under 0.3 is `no-match`. The searches give the event loop a turn every 64 lags and after each window, so the app's server answers while a line-up runs (`lineUp` is async).
- Windows. The first episode is cut into stretches at the edges of the excused ranges (the first and last `EXCUSED_EDGE_MS`, 120 s, and the opening and ending chapters the caller passes), and each stretch into windows of about 60 s, so no window straddles an excused edge. Each window's signal is lined up again within 2 s of the coarse offset. It agrees when its own peak is within one frame of the coarse offset and correlates at least 0.7, or when the window has no scene change (signal never 0.3). Any window that disagrees outside an excused stretch refuses the episode (`differs`): `The USBD episode differs from the JPBD one around 3:00.` `atMs` is where the pictures part: the edge between a disagreeing window and an agreeing neighbour. The coarse offset follows the larger piece of a cut episode, so when the cut is early, every window before it disagrees, and the first of them would name the wrong time. `closeness`, the mean absolute fingerprint difference at the offset, is recorded beside each window and decides nothing.
- Cache. `LineUpCache` keeps a successful line-up at `<data>/lineups/<key>.json`, `key` being `lineUpKey` (sha1 of `LINE_UP_VERSION`, both sides' disc key, playlist and chapters, and the first episode's excused ranges, so changed thresholds or a renamed opening chapter line the pair up again; raise the version with any change to the fingerprints, search or thresholds). An unreadable file reads as no line-up.

## Measured values

On the pair fixtures (`fixtures/synthetic/disc-pair-*`, 7193 frames an episode, 23.976 fps), 2026-12-08:

| Pair | Coarse offset | Peak correlation | Windows' own correlation | Own lag − offset | Closeness (opening, rest) |
|---|---|---|---|---|---|
| JP 1 / US 1 (logo before) | 72 | 0.997 | 0.985, then 1.000 | 0 in every window | 0.116, 0.001 |
| JP 2 / US 2 (starts later) | −12 | 0.999 | 0.995, then 1.000 | 0 in every window | 0.144, 0.001 |
| JP 2 / US-cut 2 (96 frames cut at 2:31) | −108 | 0.499 | 0.09, 0.12, 0.39 (the window holding the cut), 1.000, 1.000 | 6 and 25 in the windows before the cut | refused: `differs` at 3:00 (the edge of the window holding the cut) |
| JP 1 / US 2, JP 2 / US 1 (unrelated) | – | 0.068, 0.080 | – | – | refused: `no-match` |

Lags other than the true one correlate at most 0.12 in a window. The opening's closeness is higher because of the US disc's caption plate; its scene timing still agrees. Times on an M-series Mac: fingerprinting one fixture episode took 1.7 s (the BestSource index already made); `lineUp` takes about 40 ms on a fixture pair and 0.3 s on synthetic 34,000-frame episodes, the size of a real one. The thresholds (0.3 peak, 0.7 window, 0.3 scene evidence) are set from these fixtures; check them against a real pair before relying on them, and record what that pair measures here.

## Tests

The unit tests run on the pair fixtures above. The app end to end (`encoder/tests/e2e/app.spec.ts`, project `app`) labels `disc-pair-jp` and `disc-pair-us` JPBD and USBD, titles their episodes alike, queues a remux of the Japanese disc, and checks the preview line, the `Dual-Audio.` file names and the job page's `Lined up with USBD:` line. It skips without `vspipe` and `flac`.
