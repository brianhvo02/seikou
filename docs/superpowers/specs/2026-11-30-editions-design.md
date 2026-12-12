# Editions

Status: design, 2026-11-30.

## Why

The owner keeps more than one release of the same season: a US 2-disc set with the English dub and subtitles beside a
Japanese 6-volume set, a run of Japanese volumes beside a later box, a standard release beside a remaster. Today they
collide. A season's discs are grouped by disc number (`slots` in `packages/titles/src/catalogue.ts`: the same number,
or the same content without one, is "one disc with several copies"), so the second set's Vol.1 and Vol.2 become
"copies" of the first set's Disc 1 and Disc 2, only one of each plays, and the episode list is built from each slot's
first copy, mixing the two sets. This happened in the real library: the matcher filed a Japanese 6-volume set into a
season that already held the owner's US 2-disc set, as discs 1–6.

Country is one attribute of an edition, not the feature: two Japanese releases collide the same way.

## Goals

1. **Two sets of one season never merge.** Each edition has its own disc slots and its own episode list. Edition A's
   Disc 1 is never a copy of edition B's Vol.1.
2. **Editions form on their own.** When a second set lands in a season that already holds one, it becomes its own
   edition without the owner doing anything. (The case above was filed by the matcher, not by the owner.)
3. **Each edition says what it is:** a name, region, publisher, catalogue numbers, and the audio and subtitle languages
   of its discs, detected where possible. Each disc shows the episodes it holds ("Disc 2 · Episodes 7–12").
4. **A preferred edition** per title, chosen by the owner, else by the title's source: Japanese for anime, US for Western titles (§4).
5. **The owner can override everything:** rename an edition, merge two, move a disc to another edition, set the
   preferred one.
6. **Shūkō (the owner's sorter) can name the edition** when it files a disc, so a grab lands in its own edition.

## Non-goals (decided by the owner)

- **No shared place across editions.** Resume points stay per disc and playlist, as today. Switching editions starts
  that edition's own place.
- **Subtitles don't follow the episode across editions.** A subtitle (uploaded, fansub, release upload) stays on the
  disc and playlist it was attached to. Episode attachments already store `discKey` and `playlistId`
  (`SubtitleAttachment` in `packages/nas/src/nas-api.ts`), so this is today's behaviour.
- **Viewers don't switch editions by accident.** Picking another edition is a deliberate act on the season screen.

## Anti-goals

- A season with one set of discs must behave exactly as today: no edition chooser, no change to its episode list,
  places, subtitles or the Encodes library. The only visible change is the episode range on each disc row (§4).
- No stored value changes meaning. Owner choices, disc ids, place keys, subtitle attachments and encode tags stay as
  they are; an edition is an addition.
- A copy of the same disc (the same content on two drives) must still be one disc with two copies, not two editions.

## Approaches

1. **Automatic, by set (chosen).** The matcher already groups discs by parent folder (`packages/titles/src/match.ts`).
   When two groups land in the same season and their discs collide, each group becomes an edition, with its details
   read from the discs. The owner can rename, merge, split and pick the preferred one; Shūkō can name the edition.
2. **Only by hand.** Discs stay merged until the owner splits them. Rejected: every second set collides first, which is
   what just happened.
3. **A release list the owner keeps.** Releases recorded with catalogue numbers and publisher, discs attached to them.
   Rejected as the main mechanism (too much upkeep), but its details are filled in automatically under approach 1.

## Design

### 1. What an edition is

An edition is a set of discs of one season (or of a film title's single season), identified by a stable key. Every
season has at least one edition; a season with one edition shows none of this (anti-goal 1).

- **Membership.** A disc belongs to exactly one edition of the season it is shown in.
- **Key.** Stable across a rescan and across a disc moving folders. Copies of a disc share an edition (they share the
  content fingerprint the choices already follow). The builder picks the derivation; it must survive the cases in §6.
- **Details:** name; region (a country, or unknown); publisher; catalogue numbers; audio languages and subtitle
  languages (the union over its discs' main playlists); disc count; the episode range of each disc.

### 2. How discs are sorted into editions

- **Default:** one edition per season.
- **A set** is the discs of one release. Shūkō names it (§5). Otherwise it is the discs under one **release folder**:
  the nearest folder above the disc folders that holds a run of volumes or discs (a `<show Vol.1-n>`, a `BOX` folder,
  a `<show>` or `<show S#>` folder whose children are numbered discs or volumes), the box family `match.ts` already
  builds. A disc with no such folder (one volume per top-level folder, a flat disc, Downloads) is a set of its own.
  Real layouts, from the owner's library (2,459 discs, 109 folder shapes): about 60% of discs share a parent folder with
  their set; the rest are one volume per top-level folder, so a parent folder alone does not define a set.
- **A second edition forms** when a set lands in a season and, against the discs already there, either a disc number
  collides with a disc that is not the same disc, or its discs cover episodes the existing edition already covers.
  One episode is excused: the episode a disc ends on when the next-numbered disc in the same folder begins with it (a
  long cut opening the next disc), so such a season stays one edition (added 2026-12-12).
  Otherwise the set joins the existing edition (a set completed later, a missing volume added, single volumes arriving
  one per folder). A film title's discs: a second release of the same film (a remaster, a deluxe set) is always its own
  edition when its main feature disc is not the same disc.
- **The same disc** is the same content fingerprint: one disc with copies, as today. The library holds only full disc
  backups, no re-rips or remuxes (6 fingerprint pairs are true copies; the about 10 other same-titled pairs are real
  second releases), so no looser test is needed.
- **Owner choices and Shūkō** can name the edition a disc goes in (§5); that wins over the automatic sort.
- **Owner overrides** live in `owner.json` beside the choices and follow the disc fingerprint like choices do: move a
  disc to another edition, merge two editions, name an edition, set its region. Saved choices themselves are never
  rewritten.
- A disc with no disc number goes in the edition of its group.

### 3. Details detected automatically

- **Region:** from `bdmt_<lang>.xml` languages in `META/DL` (already in the evidence as names by language), from
  catalogue-number prefixes in the folder or disc names (the evidence already extracts catalogue-number-like tokens;
  Japanese prefixes such as `TCBD-`, `KAXA-` and similar map to Japan, a small committed table the builder extends),
  else unknown. Shūkō can pass the region it knows.
- **Catalogue numbers:** the tokens the evidence already finds.
- **Publisher:** from the catalogue prefix table where it names one, else unknown. (A TheDiscDB hit may name it.)
- **Languages:** from the main playlists' STN audio and PG/TextST streams (language codes), read with the evidence.
- **Name:** the owner's name, else built from the details ("Japan · 6 discs · Japanese", "US · 2 discs · English dub,
  English subs"), else "Edition 1/2".

### 4. What viewers see

- A season with two or more editions shows the preferred edition's discs and episodes, and an edition switch
  (the other editions by name, with their languages) on the season screen. Picking one shows that edition's discs and
  episodes. The pick is remembered per person per title (a viewer setting, not a place), so it covers every season of the title the viewer sees.
- Each disc row shows its episode range ("Disc 2 · Episodes 7–12") in every season, editions or not, where the episode
  list is known. This is the one visible change for a season with one set (the owner asked for episode ranges).
- **Scope:** an edition is a release, so it can span the parts or seasons its discs are shown in (a US box re-read
  across Part 1 and Part 2 is one edition). The viewer's pick is kept per person per title; a season without the
  picked edition shows the preferred one. Up next follows the place's disc, then, crossing into a season without that
  edition, the preferred one. Editions are decided before re-reading, which then works within each edition.
- **Extras** belong to the edition of their set.
- **Older apps and the encoder** see the preferred edition only: `SeasonDetail.discs` and `episodes` hold the shown
  edition's, and the other editions come in a new field. The encoder's By show encodes from the preferred edition; the
  Encodes library keeps one encode per episode as today.
- Episodes play from the edition shown. Continue watching and Up next follow the place's disc, so they stay in the
  edition the viewer was watching.
- **Preferred edition (decided by the owner):** the owner's pick per title, else by the title's source:
  - an AniList title (anime): the Japanese release (region Japan);
  - a TMDB title or an own title (Western): the US release first;
  - when no edition has that region, the edition that was there first.

  An edition whose region is unknown counts as Japanese when its audio is Japanese only, and as US when it has English
  audio, for this rule only. A second set arriving can therefore change the preferred edition of an anime title (a
  Japanese set after a US one), as the owner wants. Fansub line-ups follow the preferred edition (§6); subtitles
  already attached stay on their discs.

### 5. Writes and Shūkō

- A `title` owner choice gains an optional `edition: { key, region?, label? }`. Discs whose choices carry the same key
  are one set and one edition, whatever their folders; a key the season doesn't hold yet makes a new edition. Without
  it, the automatic sort applies. The choice route and `anilist-place` stay as they are otherwise.
- Shūkō files one choice per disc (`PUT admin/choices/<discId>`) and passes the grab's torrent infohash as the key, with
  the region it knows (`JP`, `US` or other ISO country codes) and the release name as the label. Discs the matcher files
  on its own carry no key and are sorted automatically.
- Owner routes to list, rename, merge and set the preferred edition, and to move a disc to another edition.

### 6. Cases the design must handle

- The real case: a US 2-disc set filed by the owner, then a Japanese 6-volume set filed by the matcher, in one season.
  Result: two editions, Disc 1–2 and Vol.1–6, each with its own episode list.
- The same disc on two drives (same fingerprint): one disc, two copies, one edition.
- A set completed later: Vol.1–3 now, Vol.4–6 next month, same folder: one edition.
- Volumes and a box of the same release in different folders, with different content: two editions.
- An edition's discs move to another folder or drive: same edition, same name and preferred status.
- Re-reading (season parts, joins, box spans parts) works within one edition: a box is split across parts by its own
  discs' episode counts, never mixed with another edition's.
- The Encodes library is unaffected: an encode names its source disc.
- Fansubs: Find fansubs lines up against the preferred edition's discs; other editions get their own line-ups only when
  the owner asks for that edition. (Builder may propose otherwise if the fansub service makes another split cleaner.)

## What's left to the builder

- The edition key's derivation (§1), the collision test's exact form (§2), the prefix table's first contents (§3), the
  wire shape (`SeasonDetail` editions, `DiscSlot` episode range), and where the viewer's edition pick is stored.
- How the owner screens look, following the Spin-offs and Joined shows lists' patterns.
