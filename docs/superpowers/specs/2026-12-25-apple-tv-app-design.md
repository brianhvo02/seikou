# Seikō on Apple TV, first step: the library to a playing episode

2026-12-25. The first of several steps that turn the Apple TV measuring app (`tvos-spike/`) into a real app.

## 1. Intent

The owner wants Seikō on the television to act like the site's NAS library, in full, for a viewer. The spike
proved the hard parts on the owner's Apple TV 4K (2nd generation): the engine runs in the system's script engine with
no JIT, video goes through the hardware decoder, sound over HDMI, PG subtitles, HDMV menus and BD-J menus draw over
the picture (BD-J on a thread of its own), and a disc plays from the NAS. What it lacks is everything a person meets
first: it lists the NAS's folders, has no art, no titles, no seasons, no resume, and is driven by launch arguments.

This step builds the path a viewer takes most: pair, find a title, pick an episode or a disc, and play it from where
they left off. Later steps, each with its own design: the player's controls (seeking, sound and subtitle menus, the
quality menu during playback), library filters, the music shelf, the Encodes library.

## 2. Goals, non-goals, anti-goals

Goals:

- The app needs a NAS and says so: it opens at pairing, and at the library once paired. An Apple TV has no files to
  open, so nothing in the app offers one.
- The library, series, season, film and before-it-plays screens show what the site shows a viewer, decided by the
  same code (section 5), so the two never disagree about what a title holds, which episode is next, or what resume
  offers.
- Everything is reached with the Siri Remote's arrows, select, back and play/pause, and what is in focus is plain from
  across a room.
- A place saved on the television is offered on the site and the other way round.

Non-goals (this step):

- The owner's tools: Unsorted, re-filing, joins, season links, people and invites, hidden titles, drives, uploads,
  relay settings, fansub review. They stay on the site for good, not only for this step.
- Seeking, fast forward, sound and subtitle menus, the quality menu during playback, filters, music, encodes,
  browsing by folder, the WebRTC route (HTTPS only, as the spike), picking one copy of a disc held twice.
- Distribution. It is installed on the owner's own Apple TV from Xcode. The Java class library is bundled as the spike
  bundles it; if the app is ever given to anyone else it must come from the NAS instead (its licence, `CLAUDE.md`
  Constraints), which is a later decision.

Anti-goals:

- A second copy of the library's rules in Swift. If the television and the site can drift apart, this failed.
- A web page in a box. tvOS has no web view; even if it had, focus and scrolling must be the system's own.
- Real titles from the owner's library in the repo: fixtures, screenshots and tests use made-up names.

## 3. Constraints

- tvOS has no web view and its JavaScriptCore has no JIT, no `SharedArrayBuffer`, timers, `fetch`, `Blob`,
  `IndexedDB` or Web Crypto. The spike supplies the first four (`tvos-spike/js/shims.js`, `Sources/Net.swift`,
  `Sources/JavaThread.swift`).
- The repo's packages never import React or `src/`; the app may import both the packages and `src/ui` model files.
- Licensing as `CLAUDE.md` states: new files LGPL-3.0-or-later; `packages/bdj/native/` compiled in as the spike does.
- A free Apple account: installs last seven days, no TestFlight. Development only.
- The NAS is reached at its paired HTTPS base; on the owner's network that is a tailnet address, so the Apple TV
  runs Tailscale.
- The script engine is slow: nothing a person waits on (focus moving, a row scrolling) may wait on script. Script
  answers with data; the screen moves on its own.

## 4. Approaches

- **A, chosen. Native screens, the site's own logic.** Screens in SwiftUI; what they show comes from the site's
  model code running in the script engine beside the player. Each layout is written a second time, in Swift; the
  rules are not. Chosen by the owner for a proper television feel with one copy of the rules.
- **B. React Native for TV.** Screens stay in TypeScript, but it brings a second script engine, its own build system
  and a bridge to every native piece the player already has, and the site's components would still be rewritten
  because they are made of web elements.
- **C. Everything in Swift.** The simplest app, but about 7,000 lines of model code and `@seikou/titles` would exist
  twice.

## 5. How it is built

### 5.1 Where it lives

A new application folder `tvos/`, beside `encoder/` and `server/`: `tvos/app/` (Swift, an `xcodegen` project as the
spike), `tvos/js/` (TypeScript bundled with esbuild into the two scripts the app loads: the player's and Java's),
`tvos/README.md`, and its spec here. The spike's working pieces move over and are tidied as they move (video,
decoder, sound, overlay, network, sign-in, the native BD-J loop, Java's thread); `tvos-spike/` stays as the measuring
bench until the app can do what it does, then goes. The app is built on the branch `tvos-spike` grew on, and merges
to `main` when the owner says.

### 5.2 Three layers

```
SwiftUI screens  <--- view states (JSON) ---  screens.ts (tvos/js)  --- site models + NasClient
      |          ---- actions (JSON) ------>        |
      |                                             +--- Player (engine) --- native video, sound, overlays
      +--- native: focus, scrolling, art, the remote
```

- **The site's models, shared.** `NasClient` (it already takes `fetch`, `subtle`, `store` and `now` as
  dependencies), `title-model`, `title-index`, `library-model`, `resume-model`, `level-model`, `edition-model`,
  `language-model`, `buffer-model`, `disc-spec`, `level-session`, `PlaceSaver` and `place-apply`. None is copied. Where
  one reaches for a browser API (`buffer-model` reads `navigator.storage`), it gains an injected dependency in place,
  with the site passing the browser's.
- **Rules still inside the site's screens move out first** (the owner's decision, 2026-12-25). Some of what a screen
  decides lives in its React component, not a model: the pre-flight's sequence in `Preflight.tsx` (speed probe,
  capabilities, the levels request, the automatic level, the resume offer), `seasonIdsOf`, `extrasSeason`, the title
  cache and the 404 gate in `TitleLibrary.tsx`, the Episodes/Discs default and which edition's subtitles show in
  `SeasonScreen.tsx`. Each moves into a model file with no React (a pre-flight model that takes its steps as
  dependencies and yields what to show; the others as pure functions), the site's screen is changed to call it, and
  the site's unit and E2E tests are the guard. One screen at a time, each its own commit, before the television's
  screen for it is written. Nothing is written a second time for the television.
- **`tvos/js/screens.ts`, new.** One screen controller per screen. It calls the models and publishes a *view state*:
  plain JSON that says exactly what the screen shows (strings already worded, lists already ordered, the focused
  default named). It takes *actions* back (`open title <id>`, `pick season <id>`, `play episode <key>`, `resume`,
  `start over`, `pick level <id>`). The view states are the contract between script and Swift, typed once in
  `tvos/js/view-state.ts`, with Swift's `Codable` structs generated from it so the two cannot disagree.
- **SwiftUI, new.** Draws a view state and nothing else. It holds no rule about the library. It owns what must not
  wait on script: focus, scrolling, the art cache, transitions, the idle cycle's timer.

The spike's `uiState`/`uiTake` pair becomes this channel, pushed in both directions (no polling at the frame rate).

### 5.3 What the app supplies to the site's code

- `NasStore`: the pairing and device key. The key is made and kept in the keychain by CryptoKit, as the spike's
  `Auth.swift` does; the store hands the client a key handle, not the key.
- `subtle`: only what `NasClient` calls (`generateKey` and `exportKey` for a P-256 key, `sign` with ECDSA SHA-256),
  backed by CryptoKit against that handle.
- A small key-value store for device settings and the place outbox, in the app's Application Support, standing where
  the site uses `localStorage` and IndexedDB.
- Art: script hands Swift an art id and the NAS's URL with its token; Swift fetches, decodes off the main thread and
  caches on disk by art id. Script never holds image bytes.

### 5.4 Playback

As the spike: the engine's `Player` with native `PlayerDeps`, BD-J on its own thread, a disc opened from
`disc-spec.ts`'s `RemoteDiscSpec`. The script runs the engine's real `PlayerController` over a `WorkerLike` in the
same script context (the spike made a bare `Player`), because `PlaceSaver`, `place-apply` and `LevelSession` are
written against the controller and its snapshot, and so stay as they are (this design's call). New here: an episode is opened at its playlist and place as the site's pre-flight
opens it (`place-apply`), `PlaceSaver` saves the place to the NAS while it plays and at stop, and the quality level
chosen before playing is held through `LevelSession` and released at stop. What the television can decode is told to
the level rule and to the disc honestly (HEVC, 10-bit and HDR from the system; MPEG-2 and VC-1 are not built here, so
a Blu-ray of either is offered only at a level the NAS re-encodes, or is shown as not playable here when there is none).

Formats with no decoder here yet (the owner's decision): DVDs, HD DVDs, Video CDs and Super Audio CDs. The app asks
the NAS for them as the site does (`formats=`), so the library holds the same titles as the site's, and where Play
would be their screen says "Not playable on Apple TV yet". Nothing of theirs opens.

## 6. The screens

The look is the site's: its navy, its one blue, Instrument Sans with the system's Japanese fonts, Japanese names
tagged as Japanese. Text is sized for a television (29 pt body at 1080p). Focus is a blue light: the focused card
lifts, takes a blue rim and throws light below it; nothing else on screen is loud. Mockups the owner approved are in
`.superpowers/brainstorm/` of the working tree (not committed); the sketches below stand for them.

### 6.1 Pair

Shown when there is no pairing. The code is typed with the system keyboard; an error says what went wrong in the
site's words. Once paired the app goes to the library, and remembers.

### 6.2 Library

```
Seikō 青光   Library   Settings
STARFALL WANDERER                      (art of the poster in focus)
星降る旅人
2021   2 seasons   [HDR10]   Japanese, English
Season 2, episode 5, "The Long Tunnel". 11 minutes left.  ▬▬▬▬▭▭
Continue watching
[poster][poster][poster][poster][poster] ...
All titles                                                    A C G H L M ...
[poster][poster][poster][poster][poster][poster][poster]
```

- The top of the screen describes the poster in focus: name, the Japanese name where there is one, year, how much
  there is, the dynamic range badge, languages, and for a started title where it was left. Only what the NAS sends
  is shown: it sends no sound format and no synopsis, so neither appears in this step (the owner's decision; the
  sketches' `[5.1]` badge and the series screen's line of description are dropped).
- Rows: Continue watching (the NAS's list, as the site's row), then every title A to Z in a grid with a letter rail.
  Titles the site would not show this person are not shown.
- **The idle cycle.** After 8 s without a key press, the top stops describing the focused poster and steps through
  other titles, one every 8 s with a slow cross-fade: titles this person has not started, in random order, never one
  in Continue watching. Select opens the title on show; any arrow returns the top to the focused poster, and nothing
  below ever moves. It stays still when the system's Reduce Motion is on, and while anything is playing or a sheet
  is open. The owner asked for the cycle; the timings and the choice of titles are this design's. "Not started" is
  "not in Continue watching" (the NAS sends no per-title progress in the list), so a title watched to its end can
  appear; telling them apart needs a NAS change and is left for later.
- Tabs for Encodes and Music appear when their steps are built. Settings holds only Unpair and the app's version
  for now.

### 6.3 A series, a season, a film

```
STARFALL WANDERER                   Season 1   Season 2   Films   Extras
星降る旅人                          Episodes   Discs
2021  24 episodes [HDR10]            1  Low Tide Post            24 min
Japanese, English                    ...
[ Resume episode 5 ] [ Play from 1 ] 5  The Long Tunnel          24 min   <- in focus
Edition  [UHD, 2023 | Blu-ray, 2021]    11 minutes left ▬▬▬▭▭
```

- Left: what it is, and the main button, which always says what it will do: "Resume episode 5", "Play episode 6"
  when 5 is finished, "Play episode 1" when nothing is started. On a season with no known episodes it is "Play
  disc 1". The site has no such button, so its rule is new, written as a shared model beside the others
  (`src/ui/nas/`) that the site can adopt: the NAS's Continue item for this title when there is one (resume or up
  next), else the first episode of the season shown that is not finished by `titleProgress`, else its first episode
  (this design's call).
- Right: the seasons (with the site's parts, spin-offs, films and extras as the site orders them), then **Episodes
  and Discs as two tabs**, as the site's season screen. Episodes is the default when the season's episodes are known;
  when they are not, the list is the discs alone.
- **Episodes** plays one episode from its place on its disc, with progress shown as the site shows it; the episode
  to watch next is in focus when the screen opens.
- **Discs** lists the season's discs with the episodes each holds, then the extras discs. Opening one plays the disc
  itself from its own start, with its menus. A disc held in more than one copy opens the first copy that is
  reachable.
- Editions switch in place, and the pick is remembered as the site remembers it (`setEditionPick`).
- A film is this screen without the tabs: one Play button, and its discs listed when there is more than one.

### 6.4 Before it plays

A sheet over the series screen, shown only when there is something to ask or say; otherwise the episode plays at
once.

```
The Long Tunnel
Starfall Wanderer, season 2, episode 5
[ Resume from 13:04        saved on Living room iPad, yesterday ]   <- in focus
[ Start from the beginning ]
Quality    Original   4K HDR10, 62 Mbit/s, fits this connection
```

- Resume and Start from the beginning are `resume-model`'s offers, in its words.
- Quality is `level-model`'s pick for this connection and this television, shown with its reason and changeable
  here; the speed probe runs as the site's does. The sheet does not show sound or subtitles: nothing knows which
  tracks a disc will start with before it is opened (the owner's decision; the sketch's two lines are dropped).
- The site's "buffer first" offer is left out: the television plays or says the connection is too slow for the
  level and offers a lower one.
- The NAS being unreachable, a disc gone, and no GPU room for a level each say so in the site's words, with a way
  back.

### 6.5 While it plays

As the spike, tidied: play/pause pauses; select opens the disc's pop-up menu when no menu is up; back closes a
pop-up the viewer opened, and otherwise stops, saves the place and returns to the series screen with focus on what
was playing; leaving the app pauses and stays paused. At an episode's end the app returns to the series screen with
the next episode in focus (playing on by itself is the player-controls step's to decide).

## 7. Testing

- `tvos/js` is tested with Vitest like the rest of the repo: each screen controller against a fake `NasClient`
  answer set with made-up titles, asserting the view state. This is where the rules are checked.
- A view-state test keeps the generated Swift structs equal to `view-state.ts`.
- Swift: a snapshot of each screen drawn from a recorded view state, in the tvOS simulator, and one end-to-end run
  in the simulator against the NAS stand-in the E2E tests use (`tests/e2e/nas-server.ts`): pair by code, open a
  title, play an episode for a few seconds, stop, see the place offered.
- CI runs the Vitest part (add `tvos/js` to `scripts/ci-changes.sh`'s groups). The Swift snapshot and simulator
  runs are local to the developer's Mac for now: CI has no macOS runner (this design's call).
- On the owner's Apple TV: the spike's fixed-run tool, moved over (`tvos/tools/fixed-run.py`), launches the app
  and times its screens; the owner holds the remote, and looks.

## 8. Left to the builder

- The exact SwiftUI structure, the art cache's size and eviction, transition timings other than the idle cycle's.
- How the Swift structs are generated from `view-state.ts`.
- The order the spike's pieces move over, and which of its launch arguments survive as test hooks.
- Wording of states the site has no words for (the idle cycle has none; "Play disc 1" is new).
