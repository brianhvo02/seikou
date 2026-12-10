# Disc languages in the library

A short design. Mockups: the canvas "Disc languages in the library" (option C, and the grid tags).

## Why

The owner keeps several copies of the same disc (a Japanese release, a US release, a European one) and wants to see,
before opening one, which audio and which subtitle languages each copy has. On the library grid the question is
narrower: can I watch this title in my language?

## Goals

- Each disc copy on a season screen shows its languages, audio and subtitles both, each language once, marked with
  what it has (option C).
- Each title card and title row in the library shows at most two short tags about the viewer's language: `English
  dub`, `English subs`, or `No English`.
- No new reading of discs: the NAS already records each disc's languages (`DiscEvidence.languages`, the longest
  title's audio and subtitle codes).

## Non-goals

- Languages of encodes, remuxes or fansub subtitles stored on the NAS.
- Codecs or channels (`DTS-HD MA 5.1`); the languages only.
- Filtering or sorting the library by language.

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

- The viewer's language: their disc preference's subtitle language when pinned, else their audio language when pinned,
  else the browser's (`navigator.language`, mapped to ISO 639-2 the way `level-model.ts` already maps it).
- The title's original language: `originalLanguage`-style rule (an AniList title is Japanese, else the first audio
  language).
- Tags, using the existing chip look:
  - the viewer's language is the original: no tag (an English film for an English viewer says nothing);
  - else `<Language> dub` when it is among the audio languages, and `<Language> subs` when among the subtitles (one,
    both or neither);
  - neither: `No <Language>`.
- Nothing shown when the title's `languages` is null or absent.

### Docs

- `CHANGELOG.md` under Unreleased (Added).
- `docs/nas.md`: a sentence on what the marks and tags mean.

## Left to the builder

- Exact CSS (follow the mockup and the existing `.badge`/`.tag` tokens; light theme must keep its contrast tests).
- Whether the language-ordering and tag rules live in `edition-model.ts` or a new small model file (pure, unit-tested).
