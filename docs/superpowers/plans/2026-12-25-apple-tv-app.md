# Seikō on Apple TV, first step: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A real Apple TV app in `tvos/` that pairs with a NAS, shows the title library, series and film screens and
the before-it-plays sheet, and plays an episode or a disc with its place saved to the NAS.

**Architecture:** SwiftUI draws *view states* (plain JSON) and sends *actions* back; screen controllers in
`tvos/js/` build those states from the site's own model code and `NasClient`, in the JavaScriptCore context that
also runs the engine. Rules still inside the site's React screens move into shared model files first, so nothing is
written twice. Native video, sound, overlays, network and the BD-J loop come over from `tvos-spike/`.

**Tech stack:** TypeScript (strict, repo settings) bundled by esbuild; Vitest; Swift 5 / SwiftUI on tvOS 17+,
`xcodegen`; JavaScriptCore; CryptoKit; the engine and BD-J packages unchanged.

**Spec:** `docs/superpowers/specs/2026-12-25-apple-tv-app-design.md`. Read it first; this plan argues from it.

## Global constraints

- Work in the worktree `/Users/takeakisoba/seikou/.worktrees/followups`, branch `tvos-spike`. Never push.
- No library rule is written in Swift, and none is written a second time in `tvos/js`: a rule the site has is
  imported from `src/ui/…` or a package.
- Packages never import React or `src/`; `tvos/js` may import both packages and `src/ui` model files (never a
  `.tsx`).
- New files start with `SPDX-License-Identifier: LGPL-3.0-or-later` (`//` in TS and Swift). Every export has a doc
  comment; no comment names planning history (`npx vitest run tests/documentation.test.ts` covers `src/`; hold
  `tvos/js` to the same standard).
- Made-up names only in fixtures, tests, snapshots and commit messages (Starfall Wanderer, Lantern Road, The Glass
  Orchard, Signal Fires, Salt Road). Never a title from the owner's library.
- "Seikō" where a person reads it on screen, "Seikou" in identifiers, paths, comments and logs. 青光 only beside it.
- Nothing a person waits on (focus, scrolling) waits on script: a view state carries everything a screen needs
  until the next action.
- HTTPS only (no WebRTC route). The app asks the NAS with the site's `formats=` list.
- The idle cycle starts after 8 s without a key and steps every 8 s.
- TV text is 29 pt body at 1080p; colours are `src/ui/tokens.css`'s dark values.
- Commit after each task with the repo's message style and the two attribution lines the session gives.
- After any change under `src/ui/nas/`: `npx tsc -b`, `npx vitest run src/ui/nas`, and
  `npx playwright test tests/e2e/nas.spec.ts --project=chromium` (stop a stale preview on :4173 first; one checkout's
  NAS E2E at a time).

## Review focus

Conditions the spec implies that no screen's happy path exercises; each is pinned to a task below.

1. **The NAS stops answering, or the hour-long token expires, while browsing or on the sheet.** Expected: the screen
   says so in the site's words with a way back, and the next action works once the NAS is back. (Tasks 9, 12)
2. **A large library** (1,500 titles). Expected: the library view state builds once, stays under 1 MB of JSON, and
   moving focus never calls script. (Tasks 10, 16)
3. **The title library is closed to this person (404 gate), or the library is empty.** Expected: a plain message, not
   an empty wall or a spinner. (Task 10)
4. **A title's poster is missing or its fetch fails.** Expected: the card shows the name on the placeholder colour and
   the top area falls back to the navy. (Tasks 10, 15)
5. **An episode that is one part of a play-all playlist, and a disc that changed since it was listed
   (`disc-changed`).** Expected: the part plays from its own start and resumes inside its bounds; a changed disc says
   `DISC_CHANGED_COPY` and returns. (Tasks 5, 12)

## File map

```
src/ui/nas/title-screen-model.ts   rules moved out of TitleLibrary.tsx and SeasonScreen.tsx        (Task 1)
src/ui/nas/title-cache.ts          the titles/detail promise cache, no React                        (Task 1)
src/ui/nas/next-episode-model.ts   the main button's rule (new, shared)                             (Task 2)
src/ui/nas/preflight-model.ts      every derivation of Preflight.tsx, pure                          (Task 3)
src/ui/nas/preflight-run.ts        the pre-flight's requests and state, no React                    (Task 4)
tvos/js/view-state.ts              the contract: ViewState and Action                               (Task 6)
tvos/js/host.ts                    what the app supplies to script (interface + fakes)              (Task 7)
tvos/js/nas-host.ts                NasStore and SubtleCrypto stand-ins over the host                (Task 7)
tvos/js/app-model.ts               which screen is up; routes actions                               (Task 8)
tvos/js/screens/{pair,library,title,preflight}.ts, idle-cycle.ts                                    (Tasks 9-12)
tvos/js/engine-host.ts             PlayerController over an in-process WorkerLike                   (Task 13)
tvos/js/playback.ts                launch, places, levels, stop and return                          (Task 13)
tvos/js/main.ts, tvos/js/java.ts   the two bundles' entries                                         (Task 14)
tvos/app/                          Swift: ScriptHost, Views/, Design/, Player/ (from the spike)     (Tasks 14-18)
tvos/tools/                        gen-swift-states.ts, fixed-run.py                                (Tasks 6, 19)
```

---

## Part A: rules out of the site's screens

### Task 1: title and season rules, and the title cache

**Files:** Create `src/ui/nas/title-screen-model.ts`, `src/ui/nas/title-cache.ts` and their `.test.ts`. Modify
`src/ui/nas/TitleLibrary.tsx` (lines 125-190: `seasonIdsOf`, `cacheOf`, `cached`, `loadTitles`, `loadTitle`,
`forgetTitle`, `forgetTitles`, `isGateClosed`, `extrasSeason`) and `src/ui/nas/SeasonScreen.tsx` (line 206, the tab
default) to import them.

**Interfaces — produces:**

```ts
// title-screen-model.ts
export function seasonIdsOf(detail: TitleDetail): readonly string[];
export function extrasSeason(detail: TitleDetail): SeasonDetail;
export type SeasonTab = 'episodes' | 'discs';
export function seasonTabs(season: SeasonDetail): readonly SeasonTab[];   // ['episodes','discs'], or ['discs'] when season.episodes is null
export function isGateClosed(err: unknown): boolean;
// title-cache.ts
export class TitleCache {
  constructor(nas: Pick<NasClient, 'titles' | 'title'>);
  titles(): Promise<TitleSummary[]>;
  title(id: string, filters?: OfferFilters): Promise<TitleDetail>;
  forgetTitle(id: string): void;
  forgetTitles(): void;
}
export function titleCacheOf(nas: NasClient): TitleCache;                 // one per client (the WeakMap the screen had)
```

- [ ] **Step 1:** Write tests: `seasonTabs` gives `['discs']` for `episodes: null`; `extrasSeason(d).id === d.title.id + '#extras'`; `TitleCache.title` asks the client once for two calls and again after `forgetTitle`; a rejected load is not cached.
- [ ] **Step 2:** Run `npx vitest run src/ui/nas/title-screen-model.test.ts src/ui/nas/title-cache.test.ts`; expect failures (no module).
- [ ] **Step 3:** Move the functions verbatim (bodies unchanged), make the two screens import them, delete the originals.
- [ ] **Step 4:** Run the Global Constraints' three checks for `src/ui/nas/`. Expect all green.
- [ ] **Step 5:** Commit `refactor(nas): the title screens' rules in model files`.

### Task 2: the main button's rule

**Files:** Create `src/ui/nas/next-episode-model.ts` and its test.

**Interfaces — produces:**

```ts
export type MainAction =
  | { readonly kind: 'resume'; readonly seasonId: string; readonly episode: number; readonly label: string }   // "Resume episode 5"
  | { readonly kind: 'play'; readonly seasonId: string; readonly episode: number; readonly label: string }     // "Play episode 6" / "Play episode 1"
  | { readonly kind: 'disc'; readonly seasonId: string; readonly disc: number; readonly label: string }        // "Play disc 1"
  | { readonly kind: 'film'; readonly label: 'Play' | 'Resume' };
export function mainAction(o: {
  readonly detail: TitleDetail;
  readonly seasonId: string;                                   // the season shown
  readonly continueItems: readonly ContinueItem[] | null;      // nas.continueWatching()
  readonly progress: Record<string, Record<string, PlaylistProgress>> | null;   // nas.titleProgress(titleId)
}): MainAction | null;                                         // null: nothing playable
```

Rule (spec 6.3): the Continue item whose `titleId` is this title, when there is one (`resume` → resume, `up-next` →
play), even when it lies in another season (its `seasonId` is returned so the screen shows that season); else the
first episode of the season shown that `episodeProgress` (in `resume-model.ts`) does not report finished; else
episode 1; a season with `episodes: null` gives `disc` with its first disc; a movie gives `film`.

- [ ] **Step 1:** Tests, one per branch above, with a two-season made-up title; plus: a Continue item for another title is ignored; all episodes finished gives `play` episode 1.
- [ ] **Step 2:** Run; expect failure. **Step 3:** Implement. **Step 4:** Run; expect pass. **Step 5:** Commit `feat(nas): which episode a title's main button plays`.

### Task 3: the pre-flight's derivations

**Files:** Create `src/ui/nas/preflight-model.ts` and its test. Modify `src/ui/nas/Preflight.tsx` to call it in place
of its `useMemo` bodies (lines 200-330).

**Interfaces — produces:**

```ts
export interface PreflightInputs {
  readonly discId: string;
  readonly playlistId: string | undefined; readonly part: EpisodePart | undefined;
  readonly startTimeS: number | undefined; readonly resume: boolean;
  readonly manifest: DiscManifest | null;
  readonly stored: DiscPlaces | null | undefined;                 // undefined: still asked
  readonly items: readonly ContinueItem[] | null | undefined;
  readonly mbps: number | null | undefined;
  readonly levels: readonly LevelInfo[] | undefined;
  readonly caps: VideoCaps | undefined;
  readonly wasm: WasmPlayability | null | undefined;
  readonly picked: LevelId | null; readonly auto: LevelId | null;
  readonly quotaBytes: number | undefined; readonly canBuffer: boolean;
  readonly language: string;                                      // the device's language
}
export interface PreflightView {
  readonly discKey: string | null;
  readonly offer: ResumeOffer; readonly playButton: boolean;
  readonly wantsCarried: boolean; readonly placesReady: boolean;
  readonly launchPlaylist: string | undefined; readonly plannedPlaylist: string | null;
  readonly original: { readonly durationS: number; readonly playlistBytes: number; readonly audio: readonly { language: string }[] } | null;
  readonly levelAudio: number; readonly wasmCoding: 'mpeg2' | 'vc1' | null;
  readonly originalSlow: boolean; readonly checkingDevice: boolean;
  readonly levelState: ReturnType<typeof preflightLevelState>;
  readonly levelsKnown: boolean; readonly selected: LevelInfo;
  readonly plan: BufferPlan | null; readonly estimating: boolean;
}
export function preflightView(i: PreflightInputs): PreflightView;
export interface Launch { readonly start: StartPoint | undefined; readonly settings: LaunchSettings | undefined }
export function plainLaunch(i: PreflightInputs): Launch;
export function resumeLaunch(i: PreflightInputs, v: PreflightView): Launch;
export function startOverLaunch(i: PreflightInputs, v: PreflightView): Launch;
```

- [ ] **Step 1:** Tests against a made-up two-playlist manifest: no stored place → `offer.kind === 'none'`, `playButton`; a stored place past its start → resume offer; **a part of a play-all** (`part: {startS: 1440, endS: 2880}`) → `plainLaunch(...).start.timeUs === 1440e6` and a place inside the part resumes inside it; `picked` unavailable falls back to `auto`; `mbps: null` gives `plan.kind === 'play'`.
- [ ] **Step 2:** Run; expect failure.
- [ ] **Step 3:** Move each derivation from `Preflight.tsx` into `preflightView` and the three launch functions, expression for expression; `navigator.language` becomes `i.language`. The component then builds `PreflightInputs` from its state and reads the view.
- [ ] **Step 4:** Global Constraints' three checks. **Step 5:** Commit `refactor(nas): the pre-flight's derivations in a model`.

### Task 4: the pre-flight's requests

**Files:** Create `src/ui/nas/preflight-run.ts` and its test. Modify `Preflight.tsx` (its request effects, lines
166-300) to hold one `PreflightRun` and read it with `useSyncExternalStore`. Modify `src/ui/nas/buffer-model.ts`:
`storageRoom` already takes its storage; nothing else there reads a global after this task.

**Interfaces — consumes** Task 3. **Produces:**

```ts
export interface PreflightRunDeps {
  readonly nas: Pick<NasClient, 'manifest' | 'probe' | 'playbackPlaces' | 'continueWatching' | 'levels'>;
  readonly videoCaps: () => Promise<VideoCaps>;
  readonly probeVideoDecoder: () => Promise<WasmPlayability>;     // asked only for an MPEG-1/2 or VC-1 title
  readonly storageRoom: () => Promise<number>;                    // asked only when the connection is slower than the title
  readonly canBuffer: () => boolean;
  readonly language: string;
}
export interface PreflightTarget { readonly discId: string; readonly playlistId?: string; readonly part?: EpisodePart; readonly startTimeS?: number; readonly resume?: boolean }
export class PreflightRun {
  constructor(deps: PreflightRunDeps, target: PreflightTarget);
  subscribe(fn: () => void): () => void;
  inputs(): PreflightInputs;
  view(): PreflightView;
  error(): string | null;                 // the site's message for a failed manifest read (disc-changed included)
  pick(level: LevelId): void;
  retryLevels(): void;                    // after a busy refusal
  dispose(): void;                        // drops every pending answer
}
```

Timeouts and order are the component's own, unchanged: `LEVELS_TIMEOUT_MS = 10_000`, `PLACES_READ_TIMEOUT_MS`,
places asked once the manifest gives the disc key, Continue items only when `wantsCarried`, levels once manifest,
caps and the decoder speed are known, the automatic level taken once and kept.

- [ ] **Step 1:** Tests with a fake `nas` whose answers are released by hand: the order of requests above; an answer arriving after `dispose()` changes nothing; a manifest read rejecting with `NasHttpError(404, 'disc-changed')` gives `error() === DISC_CHANGED_COPY`'s message as the component showed it; `levels` never answering gives `ORIGINAL_ONLY` after 10 s (fake timers); `pick` then a levels re-ask keeps the pick.
- [ ] **Step 2:** Run; expect failure. **Step 3:** Implement and switch the component. **Step 4:** Global Constraints' three checks (the NAS E2E's pre-flight tests are the guard). **Step 5:** Commit `refactor(nas): the pre-flight's requests outside the screen`.

### Task 5: `Preflight.tsx` is only a screen

- [ ] **Step 1:** Read `Preflight.tsx` once more; anything left that decides (not draws or routes) moves into Task 3's or Task 4's file with a test. Expected remainder: route handling, the launch into `controller`, markup.
- [ ] **Step 2:** `npx vitest run tests/documentation.test.ts`, then the three checks, then the whole `npx playwright test tests/e2e/nas.spec.ts` on `chromium` and `webkit`. **Step 3:** Commit.

---

## Part B: the app's script

### Task 6: the folder, the contract, and its Swift twin

**Files:** Create `tvos/README.md`, `tvos/js/view-state.ts`, `tvos/js/view-state.test.ts`,
`tvos/tools/gen-swift-states.ts`, `tvos/app/Sources/Generated/ViewState.swift` (generated, committed),
`tsconfig.tvos.json` (referenced from `tsconfig.json`, including `tvos/js` and `tvos/tools`). Modify `vite.config.ts`
(a `tvos` test project including `tvos/js/**/*.test.ts`), `scripts/ci-changes.sh` (`tvos/` joins the unit group),
`package.json` (`"tvos:states": "tsx tvos/tools/gen-swift-states.ts"`).

**Interfaces — produces** (every later task uses these names):

```ts
export interface Art { readonly id: string; readonly url: string }            // url carries the token; Swift caches by id
export interface Lead { readonly titleId: string; readonly name: string; readonly nameJa: string | null; readonly facts: readonly string[];
  readonly badges: readonly string[]; readonly left: { readonly line: string; readonly percent: number } | null; readonly art: Art | null }
export interface Card { readonly id: string; readonly name: string; readonly nameJa: string | null; readonly poster: Art | null; readonly action: Action }
export interface EpisodeRow { readonly key: string; readonly number: string; readonly name: string; readonly length: string;
  readonly percent: number | null; readonly seen: boolean; readonly note: string | null; readonly action: Action }
export interface DiscRow { readonly key: string; readonly label: string; readonly holds: string | null; readonly action: Action | null; readonly note: string | null }
export type ViewState =
  | { readonly screen: 'starting' }
  | { readonly screen: 'pair'; readonly busy: boolean; readonly error: string | null }
  | { readonly screen: 'library'; readonly who: string; readonly message: string | null; readonly continuing: readonly Card[];
      readonly titles: readonly Card[]; readonly letters: readonly { readonly letter: string; readonly index: number }[];
      readonly leads: Readonly<Record<string, Lead>>; readonly idle: readonly string[]; readonly focus: string | null }
  | { readonly screen: 'title'; readonly lead: Lead; readonly main: { readonly label: string; readonly action: Action } | null;
      readonly second: { readonly label: string; readonly action: Action } | null; readonly notPlayable: string | null;
      readonly seasons: readonly { readonly id: string; readonly label: string; readonly shown: boolean }[];
      readonly tabs: readonly SeasonTab[]; readonly tab: SeasonTab;
      readonly episodes: readonly EpisodeRow[]; readonly discs: readonly DiscRow[];
      readonly editions: readonly { readonly key: string; readonly label: string; readonly shown: boolean }[];
      readonly focus: string | null; readonly message: string | null }
  | { readonly screen: 'preflight'; readonly under: ViewState; readonly heading: string; readonly sub: string;
      readonly choices: readonly { readonly label: string; readonly detail: string | null; readonly action: Action }[];
      readonly quality: readonly { readonly level: string; readonly label: string; readonly detail: string; readonly shown: boolean; readonly available: boolean }[];
      readonly status: 'checking' | 'ready' | 'opening'; readonly message: string | null }
  | { readonly screen: 'playing'; readonly paused: boolean; readonly menuUp: boolean; readonly message: string | null };
export type Action =
  | { readonly do: 'pair'; readonly code: string } | { readonly do: 'unpair' }
  | { readonly do: 'openTitle'; readonly id: string } | { readonly do: 'season'; readonly id: string }
  | { readonly do: 'tab'; readonly tab: SeasonTab } | { readonly do: 'edition'; readonly key: string }
  | { readonly do: 'episode'; readonly key: string } | { readonly do: 'disc'; readonly key: string }
  | { readonly do: 'continue'; readonly discKey: string; readonly playlistId: string }
  | { readonly do: 'resume' } | { readonly do: 'startOver' } | { readonly do: 'play' } | { readonly do: 'level'; readonly level: string }
  | { readonly do: 'back' } | { readonly do: 'key'; readonly key: 'up' | 'down' | 'left' | 'right' | 'select' | 'playPause' };
```

- [ ] **Step 1:** Write `gen-swift-states.ts`: reads `view-state.ts` with the TypeScript compiler API and writes `Codable` structs and enums (unions keyed on `screen` / `do`) to `ViewState.swift`; `--check` exits 1 when the file on disk differs.
- [ ] **Step 2:** `view-state.test.ts`: runs the generator in check mode and expects exit 0; round-trips one hand-written state of each screen through `JSON.stringify`.
- [ ] **Step 3:** `npx tsc -b && npx vitest run --project tvos`. Expect pass. **Step 4:** Commit `feat(tvos): the app's folder and the screen contract`.

### Task 7: what the app supplies to script

**Files:** Create `tvos/js/host.ts`, `tvos/js/nas-host.ts`, `tvos/js/fake-host.ts` (tests only), tests.

**Interfaces — produces:**

```ts
export interface Host {
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly setTimer: (fn: () => void, ms: number) => unknown; readonly clearTimer: (h: unknown) => void;
  readonly keep: { get(key: string): string | null; set(key: string, value: string | null): void };   // Application Support
  readonly keys: { make(): { readonly handle: string; readonly jwk: { kty: string; crv: string; x: string; y: string } };
                   sign(handle: string, data: Uint8Array): Uint8Array;                                 // ECDSA P-256 SHA-256, raw r||s
                   forget(handle: string): void };
  readonly language: string; readonly deviceName: string;
  readonly show: (state: ViewState) => void;
  readonly log: (line: string) => void;
}
export function hostNasStore(host: Host): NasStore;          // the pairing as JSON under keep 'pairing'; its key is { handle }
export function hostSubtle(host: Host): SubtleCrypto;        // generateKey, exportKey('jwk'), sign: nothing else (others throw)
export function makeNasClient(host: Host, rendezvousUrl: string | undefined): NasClient;
```

- [ ] **Step 1:** Tests with `fakeHost()` (keys backed by Node's `crypto.subtle`): `makeNasClient(...).pair(code, name, { nas })` against a fake fetch stores a pairing that a second client reads back; a signed challenge verifies with the exported public key; `hostSubtle(host).digest` throws.
- [ ] **Step 2-4:** Fail, implement, pass. **Step 5:** Commit `feat(tvos): the NAS client on the app's keys and storage`.

### Task 8: which screen is up

**Files:** Create `tvos/js/app-model.ts`, test.

**Interfaces — consumes** Tasks 6-7. **Produces:**

```ts
export interface Screen { state(): ViewState; act(a: Action): void | Promise<void>; dispose?(): void }
export class AppModel {
  constructor(host: Host, nas: NasClient, make: ScreenFactories);
  start(): Promise<void>;                 // 'pair' with no pairing, else 'library'
  act(a: Action): void;                   // 'back' pops; the last screen's back does nothing
  push(s: Screen): void; pop(): void; replaceAll(s: Screen): void;
  refresh(): void;                        // calls host.show(top.state())
}
```

- [ ] **Step 1:** Tests: starts at pair unpaired and at library paired; `back` from title returns to library with its earlier `focus`; an action throwing shows the top screen with `message` set and does not unwind the stack; states are shown at most once per turn (two `refresh()` in one tick → one `show`).
- [ ] **Step 2-5:** Fail, implement, pass, commit `feat(tvos): the screen stack`.

### Task 9: pairing

**Files:** Create `tvos/js/screens/pair.ts`, test.

- [ ] **Step 1:** Tests: `{do:'pair', code}` shows `busy`, then replaces the stack with the library; a refused code shows the client's error text and `busy: false`; **the NAS not answering** shows `NAS_LOST_MESSAGE` (Review focus 1); `unpair` from Settings forgets the key handle and returns to pair.
- [ ] **Step 2-5:** Fail, implement (`nas.pair(code, host.deviceName)`, lookup through the built-in rendezvous URL), pass, commit.

### Task 10: the library and the idle cycle

**Files:** Create `tvos/js/screens/library.ts`, `tvos/js/idle-cycle.ts`, tests, `tvos/js/fixtures/titles.ts`
(made-up `TitleSummary`/`TitleDetail`/`ContinueItem` builders, and `manyTitles(n)`).

**Interfaces — produces:**

```ts
export function leadOf(t: TitleSummary, left: ContinueItem | null, art: (id: string) => Art): Lead;
//   facts: year, "2 seasons" | "Film" | "3 discs", languages line (language-model.ts); badges: dynamic range (the site's badge text)
export function idleOrder(titles: readonly TitleSummary[], continuing: readonly ContinueItem[], random: () => number): string[];
export class LibraryScreen implements Screen { constructor(host: Host, nas: NasClient, cache: TitleCache, app: AppModel) }
```

Rows are the site's: `nas.continueWatching()` cards worded by `continueCard` (`resume-model.ts`), then `nas.titles()`
ordered and lettered by `title-index.ts`. Music titles (`music` set) are left out until the music step.

- [ ] **Step 1:** Tests: order and letters equal `title-index.ts`'s for a mixed Latin/Japanese list; a Continue card's action is `continue`; `idleOrder` never holds a Continue title and is a permutation of the rest; **404 gate** → `message` is the site's gate text, `titles: []` (Review focus 3); **empty library** → a message, no rows; **`manyTitles(1500)`** → `JSON.stringify(state).length < 1_000_000` and `leads` has every id (Review focus 2); **`poster: null`** → `Card.poster === null`, `Lead.art === null` (Review focus 4).
- [ ] **Step 2-5:** Fail, implement, pass, commit `feat(tvos): the library's view state`.

### Task 11: a series, a season, a film

**Files:** Create `tvos/js/screens/title.ts`, test.

**Interfaces — consumes** `mainAction` (Task 2), `seasonTabs`, `seasonIdsOf`, `extrasSeason` (Task 1),
`edition-model.ts`, `episodeProgress`, `episodePart`. **Produces** `class TitleScreen implements Screen`.

Copy fixed by the spec: `"Not playable on Apple TV yet"` for a title all of whose discs are DVD, HD DVD, Video CD or
Super Audio CD (then `main: null`); a single such disc in a playable season gets that text as its `DiscRow.note` and
`action: null`. `"Play from episode 1"` is `second` when `main` is a resume or a later episode.

- [ ] **Step 1:** Tests: a two-season series opens on the season of its Continue item with that episode's key in `focus`; `tab` then shows discs with `holds` like `"Episodes 5 to 8"` and extras discs last; a season with `episodes: null` has `tabs: ['discs']` and `main.label === 'Play disc 1'`; `edition` calls `nas.setEditionPick` and reloads through the cache's `forgetTitle`; a film has no tabs and one `Play`; a DVD-only title has `notPlayable` set and `main: null`; a disc with two copies yields one row whose action names the first copy the site's `preflightDisc` would take.
- [ ] **Step 2-5:** Fail, implement, pass, commit `feat(tvos): the series and film view state`.

### Task 12: before it plays

**Files:** Create `tvos/js/screens/preflight.ts`, test.

**Interfaces — consumes** `PreflightRun` (Task 4), `levelRows`, `busyMessage`, `REASON_COPY` (`level-model.ts`).
**Produces** `class PreflightScreen implements Screen` with `constructor(host, nas, app, target: PreflightTarget & { heading: string; sub: string }, under: () => ViewState, launch: (l: Launch, level: LevelInfo, run: PreflightRun) => Promise<void>)`.

Rules of this screen only: with `view.playButton`, `levelsKnown`, one available level and no message, it never shows
and calls `launch(plainLaunch(...))` at once. The site's buffer-first offer is not offered: when
`view.plan?.kind` is not `'play'`, `message` is `"This connection is too slow for <label>."` and the next lower
available level is the suggested focus. `storageRoom` is given as `async () => 0` and `canBuffer` as `() => false`.

- [ ] **Step 1:** Tests with a hand-released fake `nas`: nothing to ask → no state shown, `launch` called once; a stored place → choices `Resume from 13:04` (detail: device and day, the site's wording) and `Start from the beginning`; `level` picks and marks `shown`; **`disc-changed`** → `message === DISC_CHANGED_COPY`, `back` pops (Review focus 5); **token expiry mid-run** (fetch answers 401 once, then succeeds after the client's renewal) → the sheet completes (Review focus 1); a slow connection → the message above; `back` disposes the run.
- [ ] **Step 2-5:** Fail, implement, pass, commit `feat(tvos): the before-it-plays sheet's view state`.

### Task 13: playing

**Files:** Create `tvos/js/engine-host.ts`, `tvos/js/playback.ts`, tests. Source for the native `PlayerDeps`:
`tvos-spike/js/play.ts` lines 430-600 (the `Player` construction, `g.fetch`, `frame()`, `drawBdj`, the BD-J worker),
moved, not rewritten.

**Interfaces — produces:**

```ts
export interface NativeEngine { readonly deps: PlayerDeps; frame(): void; idle(): boolean }   // what the Swift frame loop calls
export function makeController(native: NativeEngine, audio: AudioOutputLike, profile: MemoryProfile): PlayerController;
//   a WorkerLike whose postMessage calls player.handle(command) on the next turn and whose onmessage receives deps.emit's events
export class Playback {
  constructor(host: Host, nas: NasClient, controller: PlayerController, app: AppModel);
  open(o: { disc: PreflightDisc; launch: Launch; level: LevelInfo; levelAudio: number; title: { id: string; name: string } | undefined; returnFocus: string }): Promise<void>;
  key(k: 'up' | 'down' | 'left' | 'right' | 'select' | 'playPause' | 'back'): void;
  stop(): Promise<void>;                  // saves the place, releases the level, closes the disc, pops to the title screen
}
```

`Playback` wires the site's own pieces: `nasDiscSpec` for the open, `LevelSession` for the level and its release,
`PlaceSaver` (its `store` a `PlaceStore` over `host.keep` for the outbox; `nas` the client), `LaunchSettingsApplier`
for a resume's settings. Keys are the spike's rules (spec 6.5). At a playlist's end with no menu up it stops and
returns with the next episode's key as focus.

- [ ] **Step 1:** Tests on `fixtures/synthetic/disc1` through a `NativeEngine` whose decoder and compositor do nothing and whose clock is stepped by hand (as `tvos-spike/js/engine-bench.ts`): opening at `timeUs: 20e6` reports a position within one second of it; `stop()` calls `putPlace` with that playlist and a time past 20 s, then `releaseViewing`; `back` with a pop-up up closes the pop-up and does not stop; the end of the playlist pops with the next episode focused.
- [ ] **Step 2-5:** Fail, implement, pass. Run `npx vitest run packages/engine packages/bdj` (nothing there changed; this guards the imports). Commit `feat(tvos): playing through the site's controller, places and levels`.

---

## Part C: the app

### Task 14: the Swift app starts and shows a state

**Files:** Create `tvos/app/project.yml` (bundle id `dev.seikou.tv`, tvOS 17.0, resources: `build/main.js`,
`build/java.js`, the class library, fonts, `audio.wasm`, `freetype.wasm`), `tvos/build-js.sh` (esbuild
`tvos/js/main.ts` and `tvos/js/java.ts`, each after `shims.js`), `tvos/js/main.ts`, `tvos/js/java.ts`,
`tvos/js/shims.js`, `tvos/app/Sources/ScriptHost.swift`, `tvos/app/Sources/SeikouApp.swift`,
`tvos/app/Sources/Player/` (moved from `tvos-spike/Sources/`: `Video`, `Decoder`, `Audio`, `Overlay`, `Net`,
`NativeLoop`, `JavaThread`, `JavaNatives`, `Pixels`, `Png`, `Zlib`, `Reserve`; `Auth.swift` becomes `Keys.swift`
implementing `Host.keys` on CryptoKit with keychain storage). Not moved: `Crossing`, `TwoEngines`, `SwiftLoop`, the
benches, and every launch argument except those Task 19 names.

**Interfaces — produces:** `ScriptHost` (owns the player's thread and context; `@Published var state: ViewState`;
`func send(_ action: Action)`), exposing to script the functions `Host` needs (`hostShow(json)`, `hostKeepGet/Set`,
`hostKeysMake/Sign/Forget`, `netStart/Take/Cancel`, `now`, `say`) and calling script's `act(json)`, `frame()`,
`idle()`. State and actions are pushed, never polled.

- [ ] **Step 1:** Build and run in the tvOS simulator: `sh tvos/build-js.sh && (cd tvos/app && xcodegen generate) && xcodebuild -project tvos/app/Seikou.xcodeproj -scheme Seikou -sdk appletvsimulator -configuration Debug build`. Expected: `BUILD SUCCEEDED`.
- [ ] **Step 2:** A placeholder root view prints `state.screen`. Launch in the simulator with no pairing: it shows `pair`. Launch with `--nas <stand-in base> --code <code>` (the two test arguments kept from the spike): it shows `library`.
- [ ] **Step 3:** Commit `feat(tvos): the app starts and shows the script's screen`.

### Task 15: the look, art, and Pair

**Files:** Create `tvos/app/Sources/Design/Theme.swift` (the dark tokens of `src/ui/tokens.css` by name; type sizes
29/34/46/78 pt), `Design/FocusLight.swift`, `Design/ArtImage.swift`, `Design/ArtCache.swift`, `Views/PairView.swift`,
`tvos/app/Resources/Fonts/InstrumentSans[wdth,wght].ttf` (SIL OFL, with its licence text, listed in
`tvos/README.md`), snapshot tests under `tvos/app/Tests/`.

- `FocusLight`: scale 1.09, a 5 pt rim in `laserStrong`, a shadow `rgba(91,140,255,0.55)` 70 pt below; with Reduce
  Motion, no scale.
- `ArtCache`: by `Art.id`, memory then disk (`Caches/art/`), decode off the main thread, at most 4 fetches at once;
  a failed or missing image yields the placeholder (the card's name on `deep`) and is retried on next appearance
  (Review focus 4).

- [ ] **Step 1:** Snapshot tests (`xcodebuild test` on the simulator): `PairView` idle, busy and with an error; a card with art, focused, and with `poster: nil`. **Step 2:** Implement. **Step 3:** Tests pass. **Step 4:** Commit.

### Task 16: the library screen

**Files:** Create `Views/LibraryView.swift`, `Views/LeadView.swift`, `Views/IdleCycle.swift`, snapshots.

Layout from the approved mockup (option B): the lead fills the top 640 pt of 1080; tabs at top left; Continue
watching as a horizontal row of posters; All titles as a lazy grid of 7 columns with the letter rail at the right
edge (focusing a letter scrolls to `letters[i].index`). `LeadView` reads `leads[focusedId]`: **focus changes never
send an action** (Review focus 2). `IdleCycle`: a Swift timer; after 8 s without a key press the lead shows
`leads[idle[n]]`, stepping every 8 s with a 1.2 s cross-fade; select sends `openTitle` for the title on show; any
arrow returns to the focused poster; off under Reduce Motion or when the view is not frontmost.

- [ ] **Step 1:** Snapshots from recorded states of Task 10's fixtures: a full library, an empty one with its message, the gate message. A unit test of `IdleCycle` with an injected clock: nothing at 7.9 s, first title at 8 s, second at 16 s, back to focus on an arrow, never while Reduce Motion is on.
- [ ] **Step 2:** Implement. **Step 3:** In the simulator with a 1,500-title state (`manyTitles(1500)` written to a file the app loads under `--state-file`): holding right scrolls without a hitch; Instruments shows no script call while focus moves. **Step 4:** Commit.

### Task 17: the series and film screen

**Files:** Create `Views/TitleView.swift`, `Views/EpisodeRowView.swift`, `Views/DiscRowView.swift`, snapshots.

Left column 760 pt: lead text, `main` and `second` buttons, the edition switch, `notPlayable` in place of the
buttons. Right column: seasons, tabs, the list. On appearing, focus goes to the row whose key is `state.focus`.

- [ ] **Step 1:** Snapshots from Task 11's fixtures: Episodes tab with a row in progress, Discs tab with extras, a film, a not-playable title, two editions. **Step 2:** Implement. **Step 3:** Pass. **Step 4:** Commit.

### Task 18: the sheet and the player

**Files:** Create `Views/PreflightSheet.swift`, `Views/PlayerView.swift` (hosts the spike's video layer and overlay
layers), `Player/Remote.swift` (Siri Remote presses and swipes to `Action.key`, menu button to `back`), snapshots.

- The sheet draws over `state.under` dimmed and blurred; the first choice is focused; quality rows below.
- `PlayerView` is up while `screen == 'playing'`; leaving the app pauses and stays paused (the spike's rule); on
  return the decoder is remade (`VideoOut.resume`).

- [ ] **Step 1:** Snapshots: the sheet with resume, with a too-slow message, while `checking`. **Step 2:** Implement. **Step 3:** In the simulator against the NAS stand-in (Task 19's script starts it): open a title, play an episode, see picture, press back, see the title screen with that episode focused and its progress bar. **Step 4:** Commit.

### Task 19: end to end, the tools, and the owner's check

**Files:** Create `tvos/tools/sim-e2e.ts` (starts `tests/e2e/nas-server.ts`'s stand-in, builds, boots a simulator,
launches with `--nas`, `--code` and a list of `--action-after <s> <json>`; asserts on the app's `say` lines and one
`xcrun simctl io booted screenshot`), `tvos/tools/fixed-run.py` (moved from `tvos-spike/tools/`, with `openpath`
replaced by `--action-after` actions). Modify `tvos/README.md` (what the app is, how to build, install and test it,
what is not built), `CLAUDE.md` (one feature-table row for this spec; `tvos/` in "What this is" and the Commands
section), `docs/roadmap.md` (the later steps).

- [ ] **Step 1:** `npx tsx tvos/tools/sim-e2e.ts`: pair by code, open the stand-in's first title, play its first episode 5 s, back; expect the log lines `screen library`, `screen title`, `screen playing`, `place saved`, then `screen title`, and that a second run's sheet offers Resume.
- [ ] **Step 2:** `npx tsc -b && npx vitest run --project tvos && npx vitest run src/ui/nas tests/documentation.test.ts && npm run licence-check`. Expect all green.
- [ ] **Step 3:** Tell the owner the Apple TV is about to be used, then build Release for `appletvos`, install on "Bedroom TV" (`xcrun devicectl device install app`), and hand over: pair with a fresh code, browse, play an episode, stop, resume, open a disc from Discs and use its menu.
- [ ] **Step 4:** Commit `docs(tvos): the app's README and its place in the repo`.

---

## Self-review notes

- Spec 5.2's "rules move out first" is Tasks 1-5; 5.3 is Task 7 and `ArtCache`; 5.4 is Task 13; 6.1-6.5 are Tasks
  9-12 (script) and 15-18 (Swift); section 7 is each task's tests plus Task 19.
- `tvos-spike/` is left as it is; removing it is a later commit once the owner has used the app.
- Not planned because the spec leaves them out: seeking, track menus, filters, music, encodes, folder browsing.
