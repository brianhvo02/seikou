# Filing patterns

Status: built 2026-12-12; the owner asked for every pattern the audit of their filing found.

## Why

The matcher is cautious on purpose: a confident wrong match is worse than Unsorted. In one library that left some
1,600 of 2,800 discs for the owner to file by hand. Their choices are a record of what the right answer was, so the
matcher's rules can be measured against it: run the matcher with every choice cleared, build the catalogue, and compare
each disc's place (title, season, disc slot, label) with the place the owner gave it.

Before this work the matcher, with the choices cleared, filed 64 of the owner's discs, 23 of them exactly where the
owner did. After it: 392, with 268 exactly there and 73 more in the same slot under another label (`Disc 9` where the
owner wrote `Vol.9`).

## Goals

1. File without asking where the measured answer was the owner's about 95 times in 100 or better.
2. Leave every other disc in Unsorted with the suggestion it has today.
3. Change nothing for a disc the owner filed: a choice still wins.

## Not goals

- Guessing volumes that continue across seasons, a bonus keyword on a Blu-ray's own folder (right 82 in 100), or which
  disc number a no-number disc has from its top suggestion: these stay suggestions.
- Name parsing for the discs that got no suggestion at all. Most need a search the sources don't answer.

## The rules

Each is in `packages/titles/src/match.ts` unless named. "Measured" is the count of the owner's discs the rule newly
filed and how many sat in the owner's slot.

- **An anime library prefers AniList over TMDB rivals** (`ANIME_LIBRARY_SHARE`, `ANIME_LIBRARY_MIN`; `decide`'s
  `animeLibrary`). A library is an anime library when AniList entries are at least two thirds of its filed discs, of 30
  or more: the discs filed before the run (`MatchContext.filed`, which the title service counts from the owner's
  choices and the matches it isn't redoing) plus those the run files without this rule. In one, an exactly fitting
  AniList entry whose only rivals are TMDB entries is the pick; another AniList rival keeps it several-fit. Each
  several-fit disc is decided both ways (`AnimeAlternative`) and the alternative takes its place only once the run
  knows the library. Without the counts (every earlier test) nothing changes. Measured: 155 filed, 3 under another
  title.
- **A season number follows the chain** (`chainSeason`). `Season 2` beside a name that fits an AniList entry at
  another place in its chain is the chain's entry at that place: the one whose names carry that season, else the
  `n`th entry when no entry before it is an unnumbered part of another. An episode range that starts past 1 and ends
  inside the first entry (`Season 3 (42-63)` of a long first entry) says the season is the release's own division, and
  the disc is the first entry's. Measured: 69 filed, 67 in the owner's slot.
- **A volume folder numbers its one Blu-ray** (`generic` in `decide`; `releaseVolume` in `volume.ts`). The existing
  rule for `Vol.3/BDROM` now covers any disc folder with no number of its own in its name or disc titles, and a label
  ending in the volume's own number. Not a DVD (a DVD beside a volume's Blu-ray is its bonus disc), not a bonus name,
  not a structure label with a number (`BD_2`), not under a folder naming a range, a disc or a box. The catalogue
  labels such a disc `Vol.N` when the matcher numbered it by the folder. Measured: 42 filed, all in the owner's slot.
- **Labels ending in 1 to n** (`trailingNumber`, in `placeDiscs`). The unnumbered discs of one folder whose names end
  in the numbers 1 to n, one each, take those numbers. A gap, a repeat or a number of three digits or more (a
  catalogue number) says nothing. Measured: 55 filed, 4 at another number (a set whose discs the owner filed as four
  volumes).
- **A DVD in a folder of its own inside a Blu-ray set** (`fileSetDvds`). With no Blu-ray beside it, the Blu-rays
  anywhere under the folder above stand in, at set depth or deeper, and the DVD goes to their one title's extras.
  Measured: 10 filed, all as the owner filed them (28 of 28 before the other rules took some).

`MATCH_RULES_VERSION` is 8, so a NAS re-matches every disc from its lookup cache on its next run.

## Accepted costs

- The anime-library rule is a prior about the shelf, not evidence about the disc. In a mixed library near the
  threshold a live-action disc named like an anime files under the anime; the owner moves it with **File differently**.
- `Disc N` where the owner would write `Vol.N` for discs numbered by their labels' endings: the names don't say which.
- Measured on one library. The thresholds are that library's.

## Tests

`match.test.ts` ("rules measured against a library filed by hand", and the set-DVD ruling it replaced),
`volume.test.ts` (`releaseVolume`), `catalogue.test.ts` (the `Vol.N` label). All names are made up.
