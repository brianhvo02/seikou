# Disc Languages in the Library Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each disc copy on a season screen shows its audio and subtitle languages (each language once, marked), and each title card and row shows tags about the viewer's language.

**Architecture:** The NAS already keeps each disc's languages in `DiscEvidence.languages`; the catalogue copies them onto `DiscRef` and a union onto `TitleSummary`, next to `dynamicRange`. The app turns them into marks and tags in one pure model file (`src/ui/nas/language-model.ts`) and draws them in `SeasonScreen.tsx` and `TitleLibrary.tsx`.

**Tech Stack:** TypeScript, React, Vitest (jsdom for components).

**Spec:** `docs/superpowers/specs/2026-12-10-disc-languages-design.md`

## Global Constraints

- New files carry `SPDX-License-Identifier: LGPL-3.0-or-later`; every export has a doc comment with no planning history (`tests/documentation.test.ts`).
- Wire fields are optional (`?:`) and an older NAS that omits them shows nothing; `null` means unknown and also shows nothing.
- Codes in `NO_LANGUAGE` (`''`, `und`, `zxx`, `mis`, `mul`) never show; codes compare case-insensitively.
- Plain names come from `languageName` in `src/ui/nas/edition-model.ts`.
- Disc marks: at most 4 languages, then `+N more`. Tag text exactly `<Language> dub`, `<Language> subs`, `No <Language>`.
- The title union leaves extras out (season discs of every edition only).
- Light and dark themes: colours from `tokens.css` variables only (`theme-contrast.test.ts`).
- After changing `packages/*/src`, run `npm run devsite:model` before `npm test`.
- Made-up names only in tests (Starfall Wanderer, Lantern Road).

## Review Focus

- A viewer language pinned as `fre` against a disc that says `fra` (or `FRE`) must match: `languageMatches` in `src/ui/disc-preferences.ts` handles B/T forms (Task 3 test).
- A disc listing English subtitles twice (SDH and plain) shows English once (Task 2 test).
- A title or disc whose languages are only `und` shows nothing, not an empty row (Tasks 2 and 3 tests).
- Browser language with no ISO 639-2 mapping and preferences on Auto: no tags at all (Task 3 test).
- A title seen through an older NAS (no `languages` field): card renders as today (Task 3 test).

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
- [ ] **Step 3:** Implement: audio languages in order, then subtitle-only ones in order; lower-cased, `NO_LANGUAGE` dropped (export `NO_LANGUAGE` from `edition-model.ts` rather than copying it).
- [ ] **Step 4:** In `DiscList`, under each copy: when `shown` is non-empty, a `<span className="disc-languages" data-testid="disc-languages">` holding, per mark, `<span className="disc-language">{name}` plus a speaker SVG when audio and a caption-box SVG when subtitles (both `aria-hidden="true"`), and a visually hidden text ` (audio)`, ` (subtitles)` or ` (audio and subtitles)`; then `<span className="title-muted">+{more} more</span>` when more > 0. Speaker path: `M11 5 6 9H3v6h3l5 4z` and `M15.5 8.5a5 5 0 0 1 0 7`; caption box: `rect x=3 y=5 w=18 h=14 rx=2` and `M7 15h4M13 15h4M7 11h10` (24-unit viewBox, stroke `currentColor`, width 2). CSS: a wrapping flex row, gap 2px 10px, font-size 0.88em; icons 15px in `var(--laser-strong)`. Use the existing visually-hidden class if `styles.css` has one; else add `.visually-hidden`.
- [ ] **Step 5: Component test** in `SeasonScreen.test.tsx`: `it('shows each copy\'s languages, marked')`: a copy with `languages: { audio: ['jpn','eng'], subtitles: ['eng'] }` → its `disc-languages` text contains `Japanese (audio)` and `English (audio and subtitles)`; a copy with `languages` absent has no `disc-languages`.
- [ ] **Step 6:** `npx vitest run src/ui/nas/language-model.test.ts src/ui/nas/SeasonScreen.test.tsx src/ui/theme-contrast.test.ts` passes.
- [ ] **Step 7:** Commit `feat(nas): each disc copy shows its audio and subtitle languages`.

### Task 3: Language tags on title cards and rows

**Files:**
- Modify: `src/ui/nas/language-model.ts` (+ test), `src/ui/nas/TitleLibrary.tsx` (`TitleCard`, `TitleRow`, `TitleLibrary` props), `src/ui/LandingScreen.tsx`, `src/ui/App.tsx` (pass the store down), `src/ui/styles.css`
- Create: `src/ui/nas/TitleLibrary.test.tsx`
- Docs: `CHANGELOG.md` (Unreleased, Added), `docs/nas.md`

**Interfaces:**
- Consumes: `TitleSummary.languages` (Task 1); `DiscPreferences`, `DiscPreferencesStore` (`src/ui/disc-preferences-store.ts`: `current()`, `subscribe()`); `languageMatches(tag, pin)` and `ISO_639_1_TO_2B` (via `src/ui/disc-preferences.ts` / `@seikou/engine/disc/player-settings`).
- Produces: `export function viewerLanguage(prefs: DiscPreferences, locale: string | undefined): string | null` (subtitle pin, else audio pin, else the locale's primary subtag mapped by `ISO_639_1_TO_2B`, else null; ISO 639-2/B); `export interface LanguageTag { readonly text: string; readonly kind: 'dub' | 'subs' | 'none' }`; `export function titleLanguageTags(languages: DiscLanguages | null | undefined, titleId: string, viewer: string | null): readonly LanguageTag[]`; `TitleCard`/`TitleRow`/`TitleLibrary` gain `viewerLanguage: string | null`.

- [ ] **Step 1: Write failing tests** in `language-model.test.ts`:
  - `viewerLanguage({...AUTO_DISC_PREFERENCES, subtitleLanguage: 'eng'}, 'ja-JP')` → `'eng'`; audio pin `'fre'` with subtitles auto → `'fre'`; all auto with `'en-US'` → `'eng'`; all auto with `'xx'` or undefined → null.
  - `titleLanguageTags({audio:['jpn','eng'],subtitles:['eng']}, 'anilist:1', 'eng')` → `[{text:'English dub',kind:'dub'},{text:'English subs',kind:'subs'}]`.
  - audio `['jpn']`, subtitles `['eng']`, anilist, `'eng'` → `[{text:'English subs',kind:'subs'}]`.
  - audio `['jpn']`, subtitles `['jpn']`, anilist, `'eng'` → `[{text:'No English',kind:'none'}]`.
  - audio `['eng']`, subtitles `['eng','spa']`, `'tmdb:movie:9'`, `'eng'` → `[]` (original is the viewer's).
  - audio `['jpn','fra']`, subtitles `['fra']`, anilist, viewer `'fre'` → `French dub`, `French subs`.
  - `null`, `undefined`, only `und`, or viewer null → `[]`.
  - Original language: `jpn` for an id starting `anilist:`, else the first audio code not in `NO_LANGUAGE`.
- [ ] **Step 2:** `npx vitest run src/ui/nas/language-model.test.ts` → new tests fail.
- [ ] **Step 3:** Implement both functions (match codes with `languageMatches`; the tag's language name is `languageName(viewer)`).
- [ ] **Step 4:** Render: in `TitleCard` and `TitleRow`, after `DynamicRangeBadge`, a `<span className="title-language-tags" data-testid="title-language-tags">` with one chip per tag (`dub`: `.badge`-like filled with `var(--badge-bg)` and `var(--ice)` text; `subs` and `none`: outlined with `var(--rim-strong)`), nothing when the list is empty. `TitleLibrary` takes `preferences: DiscPreferencesStore`, reads `viewerLanguage(store.current(), navigator.language)` through `useSyncExternalStore(store.subscribe, store.current)`, and passes the result to every card and row; `App.tsx` passes its existing `preferences` (from `getDiscPreferences`) through `LandingScreen` to `TitleLibrary`.
- [ ] **Step 5: Component test** `TitleLibrary.test.tsx` (`// @vitest-environment jsdom`): `TitleCard` for "Starfall Wanderer" with `languages {audio:['jpn','eng'],subtitles:['eng']}`, id `anilist:1`, `viewerLanguage 'eng'` → `title-language-tags` text `English dubEnglish subs`; same title with `languages` absent → no `title-language-tags`.
- [ ] **Step 6:** CHANGELOG under `## Unreleased` → `### Added`: `- **Languages in the NAS library:** each copy of a disc lists its audio and subtitle languages, and titles say whether they have a dub or subtitles in your language.` `docs/nas.md`: one sentence where the season screen's copies are described, saying a speaker marks audio, a caption box marks subtitles, and the title tags follow your disc preferences' subtitle language, else audio language, else your browser's.
- [ ] **Step 7:** `npm run typecheck && npx vitest run src/ui/nas src/ui/theme-contrast.test.ts tests/documentation.test.ts` passes, then `npm test`.
- [ ] **Step 8:** Commit `feat(nas): title cards say whether there's a dub or subtitles in your language`.
