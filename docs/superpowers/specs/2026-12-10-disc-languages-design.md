# Disc languages in the library

A short design. Mockups: the canvas "Disc languages in the library" (option C).

## Why

The owner keeps several copies of the same disc (a Japanese release, a US release, a European one) and wants to see,
before opening one, which audio and which subtitle languages each copy has. On the library grid the question is
the same, for the whole title: every language its discs have, without opening it.

## Goals

- Each disc copy on a season screen shows its languages, audio and subtitles both, each language once, marked with
  what it has (option C).
- Each title in the library shows all its languages: on a grid card as two-letter codes (filled for audio, outlined for
  subtitles), in the list view spelled out with the same marks as the disc copies.
- No new reading of discs: the NAS already records each disc's languages (`DiscEvidence.languages`, the longest
  title's audio and subtitle codes).

## Non-goals

- Languages of encodes, remuxes or fansub subtitles stored on the NAS.
- Codecs or channels (`DTS-HD MA 5.1`); the languages only.
- Filtering or sorting the library by language.
- Tags about the viewer's own language (considered, set aside for the full list).

## Approaches

- **A. Two lines in words** (a speaker line and a subtitle line under each copy): plainest, costs two lines a copy.
- **B. Chips in two shapes** (filled for audio, outlined for subtitles, two-letter codes): most compact, codes to learn.
- **C. Each language once, marked** (`Japanese 🔊  English 🔊 ▭`): both kinds in one row, names spelled out. **Picked
  by the owner.**

## Design

### Wire (`packages/nas/src/nas-api.ts`)

- `DiscRef.languages?: { audio: readonly string[]; subtitles: readonly string[] } | null`: the disc's evidence
  languages, codes as the disc gives them (ISO 639-2); null when unknown; absent from an older NAS.
- `TitleSummary.languages?: { audio; subtitles } | null`: the union over the title's placed discs (every edition,
  extras left out), null when none of them is known; absent from an older NAS.
- `packages/titles/src/catalogue.ts` fills both where it fills `dynamicRange` (`discRef`, the summary).

### Disc copies (`SeasonScreen.tsx`, `DiscList`)

- Under the folder, one wrapping row: each language once, its plain name (`languageName`), then a speaker mark if it
  has audio and a caption-box mark if it has subtitles (inline stroke SVGs, `aria-hidden`, with visually hidden text
  such as "audio and subtitles" so a screen reader hears it).
- Order: audio languages in the disc's order, then subtitle-only languages in the disc's order; codes in
  `NO_LANGUAGE` (`und`, `zxx`, …) and repeats dropped.
- At most 4 languages shown, then `+N more` (the count of languages not shown).
- Nothing shown when `languages` is null, absent or empty.

### Title cards and rows (`TitleLibrary.tsx`)

The owner picked option 2 of three (option 1: the disc-copy row on cards too, cut to 2 or 3 names; option 3: short
"English dub / subs" tags on the grid with the full list on the title page).

- Grid card (`TitleCard`): one wrapping line of chips, audio first then subtitles: filled chips (audio) then outlined
  chips (subtitles), every language, no cap. Each chip is the ISO 639-1 code in capitals (`EN`, `JA`); a language with
  no two-letter code shows its three-letter code. Two-letter because they are the codes people know, are shorter, and
  give one code per language where discs use either the B or T three-letter form (`fre`/`fra`).
- Each chip carries its full name and kind (`English: audio`) as `title` and as visually hidden text.
- List view (`TitleRow`): the disc-copy row (marks, names), every language, no cap.
- Codes are normalised (case, T forms to B) before repeats are dropped, so `fre` on one disc and `fra` on another is
  one French.
- Nothing shown when the title's `languages` is null, absent or holds only `NO_LANGUAGE` codes.

### Docs

- `CHANGELOG.md` under Unreleased (Added).
- `docs/nas.md`: a sentence on what the marks and chips mean.

## Left to the builder

- Exact CSS (follow the mockup and the existing `.badge`/`.tag` tokens; light theme must keep its contrast tests).
- Whether the language-ordering and tag rules live in `edition-model.ts` or a new small model file (pure, unit-tested).
