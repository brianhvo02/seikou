# Disc Languages in the Library Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each disc copy on a season screen shows its audio and subtitle languages (each language once, marked), and each title shows all its languages: two-letter chips on a grid card, the marked row in the list view.

**Architecture:** The NAS already keeps each disc's languages in `DiscEvidence.languages`; the catalogue copies them onto `DiscRef` and a union onto `TitleSummary`, next to `dynamicRange`. The app turns them into marks and chips in one pure model file (`src/ui/nas/language-model.ts`) and draws them in `SeasonScreen.tsx` and `TitleLibrary.tsx`.

**Tech Stack:** TypeScript, React, Vitest (jsdom for components).

**Spec:** `docs/superpowers/specs/2026-12-10-disc-languages-design.md`

## Global Constraints

- New files carry `SPDX-License-Identifier: LGPL-3.0-or-later`; every export has a doc comment with no planning history (`tests/documentation.test.ts`).
- Wire fields are optional (`?:`) and an older NAS that omits them shows nothing; `null` means unknown and also shows nothing.
- Codes in `NO_LANGUAGE` (`''`, `und`, `zxx`, `mis`, `mul`) never show; codes compare case-insensitively.
- Plain names come from `languageName` in `src/ui/nas/edition-model.ts`.
- Disc copy marks: at most 4 languages, then `+N more`. Title chips and title rows: every language, no cap.
- Codes are normalised before repeats are dropped: lower case, ISO 639-2/T forms to /B (`fra`→`fre`, `deu`→`ger`; export `T_TO_B` from `src/ui/disc-preferences.ts`). Chips show the ISO 639-1 code in capitals (the inverse of `ISO_639_1_TO_2B` in `@seikou/engine/disc/player-settings`), else the three-letter code in capitals.
- The title union leaves extras out (season discs of every edition only).
- Light and dark themes: colours from `tokens.css` variables only (`theme-contrast.test.ts`).
- After changing `packages/*/src`, run `npm run devsite:model` before `npm test`.
- Made-up names only in tests (Starfall Wanderer, Lantern Road).

## Review Focus

- `fre` on one disc and `fra` (or `FRE`) on another must count as one French, in disc marks and title chips alike (Task 2 test).
- A disc listing English subtitles twice (SDH and plain) shows English once (Task 2 test).
- A title or disc whose languages are only `und` shows nothing, not an empty row (Tasks 2 and 3 tests).
- A language with no two-letter code (`tlh`) shows its three-letter code `TLH` rather than vanishing (Task 3 test).
- A title seen through an older NAS (no `languages` field): card and row render as today (Task 3 test).

---

### Task 1: Languages on the wire

**Files:**
- Modify: `packages/nas/src/nas-api.ts` (`TitleSummary` near line 218, `DiscRef` near line 230)
- Modify: `packages/titles/src/catalogue.ts` (`discRef` near line 635, the summary near line 1107)
- Test: `packages/titles/src/catalogue.test.ts`

**Interfaces:**
- Produces: `export type DiscLanguages = { readonly audio: readonly string[]; readonly subtitles: readonly string[] }` in `nas-api.ts` (`@internal`); `DiscRef.languages?: DiscLanguages | null`; `TitleSummary.languages?: DiscLanguages | null`.

- [ ] **Step 1: Write failing tests** in `catalogue.test.ts`, beside "gives each disc its dynamic range and a title the best of its discs":
  - `it('gives each disc its languages and a title their union')`: two season discs with `languages: { audio: ['jpn'], subtitles: ['jpn'] }` and `{ audio: ['jpn', 'eng'], subtitles: ['eng'] }` → each `DiscRef.languages` equals its evidence's; the summary's `languages` equals `{ audio: ['jpn', 'eng'], subtitles: ['jpn', 'eng'] }` (first-seen order, no repeats).
  - `it('leaves extras out of a title\'s languages')`: an extra with `audio: ['fra']` → not in the summary's union.
  - `it('gives a title null languages when none of its discs is known')`: every disc `languages: null` → summary `languages: null`.
- [ ] **Step 2:** `npx vitest run packages/titles/src/catalogue.test.ts` → the three fail.
- [ ] **Step 3:** Add the type and fields; in `discRef` set `languages: e.languages`; in the summary set `languages` to the union over the seasons' discs (not `b.extras`, not season extras), null when no disc's is known.
- [ ] **Step 4:** `npx vitest run packages/titles/src/catalogue.test.ts` passes; `npm run devsite:model`; `npm run typecheck`.
- [ ] **Step 5:** Commit `feat(nas): the library sends each disc's languages and a title's`.

### Task 2: Languages on each disc copy

**Files:**
- Create: `src/ui/nas/language-model.ts`, `src/ui/nas/language-model.test.ts`
- Modify: `src/ui/nas/SeasonScreen.tsx` (`DiscList`, after `<DynamicRangeBadge range={c.dynamicRange} />`), `src/ui/styles.css` (beside `.disc-copy`)
- Test: `src/ui/nas/SeasonScreen.test.tsx`

**Interfaces:**
- Consumes: `DiscLanguages`, `DiscRef.languages` (Task 1).
- Produces: `export interface LanguageMark { readonly code: string; readonly name: string; readonly audio: boolean; readonly subtitles: boolean }`; `export function discLanguageMarks(languages: DiscLanguages | null | undefined, max = 4): { readonly shown: readonly LanguageMark[]; readonly more: number }`.

- [ ] **Step 1: Write failing tests** in `language-model.test.ts`:
  - `{ audio: ['jpn', 'eng'], subtitles: ['eng'] }` → shown `[{code:'jpn',name:'Japanese',audio:true,subtitles:false},{code:'eng',name:'English',audio:true,subtitles:true}]`, more 0.
  - audio `['jpn','eng','ger','fre']`, subtitles `['eng','ger','fre','ita','spa','dut','swe','nor','dan','fin']` → 4 shown (jpn, eng, ger, fre), more 6.
  - subtitles `['eng','ENG']` → English once.
  - `{ audio: ['und'], subtitles: [] }`, `null`, `undefined` → `{ shown: [], more: 0 }`.
- [ ] **Step 2:** `npx vitest run src/ui/nas/language-model.test.ts` → fails (no module).
- [ ] **Step 3:** Implement: audio languages in order, then subtitle-only ones in order; codes normalised (Global Constraints) before repeats are dropped, `NO_LANGUAGE` dropped (export `NO_LANGUAGE` from `edition-model.ts` rather than copying it). `code` in a mark is the normalised /B code. Add a test: audio `['fra']`, subtitles `['FRE']` → one mark `{code:'fre',name:'French',audio:true,subtitles:true}`.
- [ ] **Step 4:** In `DiscList`, under each copy: when `shown` is non-empty, a `<span className="disc-languages" data-testid="disc-languages">` holding, per mark, `<span className="disc-language">{name}` plus a speaker SVG when audio and a caption-box SVG when subtitles (both `aria-hidden="true"`), and a visually hidden text ` (audio)`, ` (subtitles)` or ` (audio and subtitles)`; then `<span className="title-muted">+{more} more</span>` when more > 0. Speaker path: `M11 5 6 9H3v6h3l5 4z` and `M15.5 8.5a5 5 0 0 1 0 7`; caption box: `rect x=3 y=5 w=18 h=14 rx=2` and `M7 15h4M13 15h4M7 11h10` (24-unit viewBox, stroke `currentColor`, width 2). CSS: a wrapping flex row, gap 2px 10px, font-size 0.88em; icons 15px in `var(--laser-strong)`. Use the existing visually-hidden class if `styles.css` has one; else add `.visually-hidden`.
- [ ] **Step 5: Component test** in `SeasonScreen.test.tsx`: `it('shows each copy\'s languages, marked')`: a copy with `languages: { audio: ['jpn','eng'], subtitles: ['eng'] }` → its `disc-languages` text contains `Japanese (audio)` and `English (audio and subtitles)`; a copy with `languages` absent has no `disc-languages`.
- [ ] **Step 6:** `npx vitest run src/ui/nas/language-model.test.ts src/ui/nas/SeasonScreen.test.tsx src/ui/theme-contrast.test.ts` passes.
- [ ] **Step 7:** Commit `feat(nas): each disc copy shows its audio and subtitle languages`.

### Task 3: Languages on title cards and rows

**Files:**
- Modify: `src/ui/nas/language-model.ts` (+ test), `src/ui/nas/TitleLibrary.tsx` (`TitleCard`, `TitleRow`), `src/ui/styles.css`, `src/ui/disc-preferences.ts` (export `T_TO_B` if Task 2 hasn't)
- Create: `src/ui/nas/TitleLibrary.test.tsx`
- Docs: `CHANGELOG.md` (Unreleased, Added), `docs/nas.md`

**Interfaces:**
- Consumes: `TitleSummary.languages` (Task 1); `discLanguageMarks`, `LanguageMark` (Task 2).
- Produces: `export interface LanguageChip { readonly code: string; readonly label: string; readonly kind: 'audio' | 'subtitles' }` (`code` the shown code, `EN`; `label` e.g. `English: audio`); `export function languageChips(languages: DiscLanguages | null | undefined): readonly LanguageChip[]` (all audio chips in order, then all subtitle chips in order, each list normalised and without repeats; a language with both appears in both lists).

- [ ] **Step 1: Write failing tests** in `language-model.test.ts`:
  - `languageChips({audio:['jpn','eng'],subtitles:['eng','ger','fra']})` → codes and kinds `JA audio, EN audio, EN subtitles, DE subtitles, FR subtitles`; the first label `Japanese: audio`, the last `French: subtitles`.
  - `{audio:['fre'],subtitles:['fra','FRE']}` → `FR audio`, `FR subtitles` (one each).
  - `{audio:['tlh'],subtitles:[]}` → one chip `TLH`.
  - `null`, `undefined`, `{audio:['und'],subtitles:['zxx']}` → `[]`.
  - `discLanguageMarks(x, Infinity)` on audio `['jpn','eng','ger','fre']` with ten subtitle languages → 11 marks, more 0.
- [ ] **Step 2:** `npx vitest run src/ui/nas/language-model.test.ts` → new tests fail.
- [ ] **Step 3:** Implement `languageChips`; share the normalising helper with `discLanguageMarks`.
- [ ] **Step 4:** Render: in `TitleCard`, after `DynamicRangeBadge`, `<span className="title-language-chips" data-testid="title-language-chips">` with one chip per `LanguageChip`: `<span className="language-chip language-chip-audio|language-chip-subtitles" title={label}>{code}<span className="visually-hidden"> {label}</span></span>`, nothing when empty. Audio chips filled (`var(--badge-bg)`, `var(--ice)` text), subtitle chips outlined (1px `var(--rim-strong)`), both `border-radius: 999px`, 0.72em, weight 650, flex-wrap with 3px gap. In `TitleRow`, the same row as the disc copies (reuse Task 2's rendering, extracted to a small `LanguageMarks` component in `src/ui/nas/LanguageMarks.tsx` taking `languages` and `max`) with `max = Infinity`.
- [ ] **Step 5: Component test** `TitleLibrary.test.tsx` (`// @vitest-environment jsdom`): `TitleCard` for "Starfall Wanderer" with `languages {audio:['jpn','eng'],subtitles:['eng']}` → three chips with text starting `JA`, `EN`, `EN`, the first with `title` `Japanese: audio`; `TitleRow` for the same title → a `disc-languages` row containing `English (audio and subtitles)`; with `languages` absent → neither `title-language-chips` nor `disc-languages`.
- [ ] **Step 6:** CHANGELOG under `## Unreleased` → `### Added`: `- **Languages in the NAS library:** each copy of a disc lists its audio and subtitle languages, and every title shows the languages of its discs: as short codes on the grid (filled for audio, outlined for subtitles) and spelled out in the list view.` `docs/nas.md`: one sentence where the season screen's copies are described, saying a speaker marks audio and a caption box marks subtitles, and on the library grid filled codes are audio and outlined codes are subtitles.
- [ ] **Step 7:** `npm run typecheck && npx vitest run src/ui/nas src/ui/theme-contrast.test.ts tests/documentation.test.ts` passes, then `npm test`.
- [ ] **Step 8:** Commit `feat(nas): every title shows the languages of its discs`.
