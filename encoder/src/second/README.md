# second/: a remux's second disc

A Japanese disc's remux can also take the English dub and English PGS of the same episode from a US disc. This area finds where an episode sits on the other discs, from what the owner saved on the Episodes page. The design is the remux second-disc spec (§5.1 for labels and pairing).

## Uses

`plan/` (episode info with its saved groups, the release label store and the episode list syntax) and `@seikou/nas` (disc keys).

## Concepts

- Episode index. `findEpisodeLocations` reads every `<data>/chapters/<disc key>/<playlist>.json` (five-digit names only, so the disc's `disc.json` label file is never read as a playlist) and answers each group whose first chapter is titled with the AniList entry and episode number asked for, on any disc but the one being remuxed. A group whose first chapter has an extra label is never answered. A file saved before groups were kept is read as each titled chapter running to the next, which needs the playlist's chapter count, so the caller supplies it; a null skips the file.
- Candidates. `titledEpisodes` is how many episodes a playlist titles, so the caller can take a disc's play-all playlist over its single-episode ones.
