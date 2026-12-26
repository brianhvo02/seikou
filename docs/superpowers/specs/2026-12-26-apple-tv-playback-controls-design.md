# Seikō on Apple TV: playback controls

2026-12-26. The second step of the Apple TV app (`tvos/`), after `2026-12-25-apple-tv-app-design.md`: what a viewer can
do while something plays.

## 1. Intent

The app plays a disc and does little else with it: Play/Pause, the disc's own menus, and Back. A viewer who missed a
line cannot go back ten seconds, and one who wants the other sound track, the subtitles off or a smaller stream has to
find them in the disc's menu, or leave. This step puts the player's controls on the television: a transport bar, a panel
with chapters, sound, subtitles and quality, skipping, scanning and scrubbing, and a way to each of the disc's menus.

The engine already does all of it (`seek`, `scan`, `nextChapter`, `selectAudio`, `selectSubtitle`, `setLevel`,
`menuCall`), and the site already has the rules. What is new is how a remote with few buttons reaches them, and how they
look from across a room.

"Proposed:" marks a call this design made where the owner had not; section 12 collects them.

## 2. What the owner decided

- The Siri Remote gives the app the click pad (arrows, Select, the touch surface), Back and Play/Pause only.
- Select, while a film plays with no disc menu up, shows the transport bar. It used to open the pop-up menu.
- The bar holds the time, a scrub bar, the title and the chapter's name, and a row of buttons: Pop-up menu (only when
  the disc has one), Chapters, Sound, Subtitles, Quality, and Top menu last (only when the disc has one; it leaves the
  film for the disc's main menu, as on the site).
- A panel, opened by those buttons or by a swipe down, has the tabs Chapters, Sound, Subtitles and Quality. Chapters
  lists each chapter with its name or number and its time, the current one marked; Select jumps there.
- Left and right skip 10 seconds; holding them scans forward or backward; swiping the touch surface scrubs; chapter skip
  exists.
- Hold Select opens the pop-up menu directly.
- Back closes the panel, then the bar, then a pop-up; with nothing up it stops playback and returns to the title screen,
  asking first. It always asks, however long the film has played.
- While any disc menu is up (HDMV or BD-J), arrows and Select go to the menu and the bar stays away, as now.
- The bar hides itself after a while.
- Subtitles in this stage are the disc's own (PG). Text subtitles (uploads, fansubs, MKV) are a later stage, and the
  panel is shaped so that they can be added.

## 3. Goals, non-goals, anti-goals

Goals:

- Skipping, scanning, scrubbing, chapters, sound, subtitles, quality and both disc menus, each in at most a few presses.
- What a disc forbids, what a track is called, which chapter plays and which level can be chosen are decided by the
  site's code. Where that code sits inside a React component it moves out first (section 5.2).
- Nothing covers the film unless the viewer asked for it, and it goes away again.
- A disc's own menus work exactly as they do today.

Non-goals (this step):

- Text subtitles of any kind, with their timing and size.
- Slow motion, frame step, angles, picture-in-picture, secondary audio, night mode, 3D output, a volume control (the
  television's remote has it).
- Playing on into the next episode, a list of a disc's titles, Disc preferences.
- Thumbnails while scrubbing: nothing makes them.
- Key repeat, and press and release sent apart, for a disc's menus.
- The system's own remote surfaces: Now Playing, the iPhone's lock screen, Siri ("skip back 30 seconds").

Anti-goals:

- A rule about a disc or a track written in Swift.
- A gesture that can move the film by accident. A thumb rests on this remote.
- A new colour, or a control that looks like another app's.

## 4. Approaches

- **A, chosen. SwiftUI controls on view states from the script.** `tvos/js/playback.ts` says what the bar and the panel
  hold; SwiftUI draws them over the picture and owns focus, scrolling, the marker under the thumb and the hide timer. It
  is how every other screen of the app is built (the owner's choice for the app as a whole), so the site's models supply
  the words, and focus and VoiceOver are the system's. Cost: a layout and a scrub gesture of our own.
- **B. AVKit's transport bar** (`AVPlayerViewController`, with its info tabs and menu items). Apple TV viewers know it,
  and scrubbing would come made. It controls an `AVPlayer`. The app has none: the engine demuxes the disc, and pictures
  go to an `AVSampleBufferDisplayLayer` with sound and clock of their own. Giving AVKit a player means remuxing the disc
  into a stream it plays, a second playback path, with menus, stills and a disc program's jumps all outside its idea of
  a film. It also takes keys for itself that the disc's menus need.
- **C. Drawing the bar in the engine's overlay**, beside the subtitle and menu planes. It would need no Swift. The
  script would draw every frame of it with no JIT, focus and scrolling would be written by hand, and VoiceOver would see
  nothing.

## 5. How it is built

### 5.1 Who does what

- **Swift** reports what the remote did, moves focus, moves the marker under the thumb, times a hold and times the hide.
- **The script** decides what that means now: whether a menu is up, what the disc masks, what each list holds. It alone
  sends the player commands.
- Moving the focus sends nothing, as on the other screens. Opening something takes one trip to the script, as pausing
  does today.

### 5.2 Site rules that move out first

As in the first step: each piece moves into a file with no React, the site's component calls it, and the site's unit and
E2E tests are the guard. Each is its own commit, before the television uses it.

| Rule | Now in | Goes to |
|---|---|---|
| A sound row: label, checked, playable or why not, the "lossless" or "core" mark, and the original's tracks at a level | `AudioMenu.tsx` | `src/ui/audio-choices.ts` |
| A subtitle row for Off and each PG track: label, checked, what the mask forbids (`pgChange`, `pgEnableDisable`) | `SubtitleMenu.tsx` | `src/ui/subtitle-choices.ts` |
| `levelItemLabel`, `levelMenuItems` (the "at least two" guard apart from the rows) | `QualityMenu.tsx` | `src/ui/nas/level-model.ts` |
| `chapterAt`; a chapter's name apart from its time (`chapterLabel` joins them) | `EncodeMenus.tsx`, `chapter-actions.ts` | `src/ui/chapter-actions.ts` |
| Which operation Play/Pause needs, the pop-up's operation, "The disc doesn't allow this here", the speed's words | `ControlBar.tsx` | `src/ui/transport-model.ts` |
| A committed seek holds the marker until the engine is within 1 s of it, or for 3 s | `SeekBar` in `ControlBar.tsx` | `src/ui/transport-model.ts` |

Used as they are: `formatTime`, `trackLabel`, `subtitleLabel`, `languageName`, `discTitle` (`player-title.ts`),
`controlsMayIdle` (`touch.ts`), `keyActionUo` (`keyboard.ts`), `pickAt` and `REASON_COPY` (`level-model.ts`),
`LevelSession`, and `PlayerController` with its `allow`.

### 5.3 The contract

`playing` in `tvos/js/view-state.ts` gains three properties, each null when not up, in shapes the generator already
reads:

```ts
readonly bar: PlayerBar | null;
readonly panel: PlayerPanel | null;
/** The question before stopping. */
readonly ask: PlayerAsk | null;

interface PlayerAsk {
  readonly heading: string;
  readonly line: string | null;
  readonly choices: readonly { readonly key: string; readonly label: string; readonly action: Action }[];
}

interface PlayerBar {
  readonly title: string;
  readonly line: string | null;          // "Season 2, Episode 5: The Long Tunnel"
  readonly timeUs: number;               // the marker, and the time as words
  readonly time: string;
  readonly durationUs: number;
  readonly length: string;
  readonly chapterStarts: readonly number[];
  readonly canSeek: boolean;
  /** Null for a playlist without chapters. */
  readonly chapter: { readonly name: string; readonly back: boolean; readonly forward: boolean } | null;
  /** What the marker under the thumb stands on. */
  readonly scrub: { readonly timeUs: number; readonly time: string; readonly chapter: string | null } | null;
  readonly scan: { readonly forward: boolean; readonly rate: string } | null;
  readonly buttons: readonly { readonly key: string; readonly label: string; readonly available: boolean; readonly action: Action }[];
  /** Why a part of the bar that is dimmed can't be used, for VoiceOver to say. */
  readonly masked: string;
  /** The bar may hide by itself now. */
  readonly mayHide: boolean;
}

interface PlayerPanel {
  /** The tab it opens at. */
  readonly tab: PanelTab;                // 'chapters' | 'sound' | 'subtitles' | 'quality'
  /** Opened by a button of the bar: the focus starts in the list, not on the tabs. */
  readonly inList: boolean;
  readonly tabs: readonly { readonly tab: PanelTab; readonly label: string; readonly empty: string | null;
    readonly groups: readonly { readonly heading: string | null; readonly rows: readonly PanelRow[] }[] }[];
}

interface PanelRow {
  readonly key: string;
  readonly label: string;
  readonly detail: string | null;        // a chapter's time, a track's mark, or why it can't be chosen
  readonly shown: boolean;
  readonly available: boolean;
  readonly action: Action;
}
```

All four tabs come with their rows, so changing tabs waits for nothing. **Rows come in groups so that text subtitles
fit**: the Subtitles tab has one group now, without a heading. Uploads and fansubs become a second group under the site's
heading "From the NAS", with their own actions, and the panel's layout stays as it is.

Actions added:

```ts
| { do: 'key'; key: …; phase: 'down' | 'held' | 'up' }   // `phase` is new
| { do: 'scrub'; timeUs: number }        // the marker moved, at most ten times a second
| { do: 'seek'; timeUs: number }         // the scrub is committed
| { do: 'endScrub' }                     // or given up
| { do: 'skipChapter'; forward: boolean }
| { do: 'chapter'; index: number }
| { do: 'sound'; track: number }
| { do: 'subtitle'; track: number | null }
| { do: 'panel'; tab: PanelTab }
| { do: 'popup' } | { do: 'topMenu' }
| { do: 'hideControls' }                 // the hide timer ran out
| { do: 'stop' } | { do: 'keepPlaying' }
```

`level` and `back` exist. `Remote.swift`'s four swipe recognisers give way to one that reports the swipes a menu takes
as an arrow going down and up, and a scrub.

The bar's time is whole seconds, so a state crosses at most about once a second while the bar is up and the film plays.
The panel's rows cross only while it is open. With nothing up, playing sends no more than it does today.

### 5.4 In `playback.ts`

`Playback.key` becomes a table by state (section 6). The transport's own state (what is up, the scrub, the held key, the
seek on its way) goes into a new file, `tvos/js/transport.ts`, which `Playback` owns for each session and which knows
nothing of screens. The lists are pure functions of the snapshot, the level state and the mask, in
`tvos/js/player-panel.ts`.

- **A key belongs to what its press began.** The script remembers what `down` did, and that key's `held` and `up` go
  there, even when a menu came up in between. Otherwise releasing Right after a scan could press Right in a menu.
- **The app's hold.** `engine.hold()` stops time when a disc refuses a pause, or when the app was left. The bar and the
  panel open over it. A command that moves the film or reads it again (a skip, scan, seek, chapter, sound, quality)
  needs time to run, so the script first asks for a real pause with `system: true` (no key for a disc's program), ends
  the hold, then sends the command. The disc stays paused where it allows that, and plays on where it does not. The
  engine's command has that flag; the controller's `pause` gets it as a parameter. *Proposed: it keeps "stays paused
  until the viewer plays it" wherever a disc lets it.*
- **The title** is `discTitle` of the launch's title and disc and the title's details, which the app has in its title
  cache. It follows the playlist, as on the site.

## 6. The remote

### 6.1 Press, hold, swipe

- **Tap and hold.** A key held for 0.5 s is a hold; released sooner it is a tap, which acts on release. Only Select, Left
  and Right have both meanings, and only with no disc menu up. Every other press acts as the button goes down, as now.
  *Proposed: 0.5 s is the site's own long press.*
- **Click and swipe.** A click on the pad's edge is an arrow; a finger moving over it without a click is a swipe. A swipe
  is horizontal or vertical by its first clear movement and stays so until the finger lifts. While a button is down, and
  until the finger lifts after it, movement is ignored: a click always moves the finger a little.
- An older Siri Remote without edge clicks has no arrows. It scrubs and opens everything, but cannot skip by 10 seconds
  or scan.

### 6.2 The key map

"Timeline" and "chapter line" are places in the bar (section 7.1).

| | Nothing up, playing or paused | Bar up, timeline in focus | Bar up, elsewhere | Panel | Disc menu up |
|---|---|---|---|---|---|
| **Select** | shows the bar | plays or pauses; commits a scrub | presses what is in focus | chooses the row | OK, to the disc |
| **Hold Select** | pop-up menu | pop-up menu | as Select | as Select | OK, once |
| **Left, Right** | shows the bar and skips 10 s | skips 10 s | moves the focus; on the chapter line, skips a chapter | moves between tabs | to the disc |
| **Hold Left, Right** | shows the bar and scans | scans | moves the focus | moves the focus | to the disc, once |
| **Up** | shows the bar | to the chapter line | moves the focus | moves the focus | to the disc |
| **Down** | opens the panel | to the buttons | moves the focus | moves the focus | to the disc |
| **Swipe left, right** | shows the bar and scrubs | scrubs | moves the focus | moves the focus | an arrow, to the disc |
| **Swipe up / down** | shows the bar / opens the panel | moves the focus | moves the focus | moves the focus | an arrow, to the disc |
| **Play/Pause** | pauses or plays, shows the bar | the same; commits a scrub | pauses or plays | pauses or plays | pauses or plays, as now |
| **Back** | asks before stopping (6.6) | gives up a scrub, else closes the bar | closes the bar | closes the panel | closes a pop-up the viewer opened, else asks (6.6) |

- *Proposed: a click on Down opens the panel as a swipe down does*, so that it can be reached without the gesture, and
  Up shows the bar, the one key left over.
- *Proposed: Select on the timeline plays or pauses.* The bar opens there, so Select twice pauses.
- **Before anything plays** ("Opening…", and "Loading…" with no playlist yet) only Back does anything. *Proposed: it
  leaves at once, as there is no playback to stop yet.* Play/Pause then only ends the app's own hold, on a disc that was
  left while it opened.
- **A paused film.** Everything works. A skip, a scrub or a chapter stays paused at the new picture, as `seek` does. The
  pop-up menu does not open on an HDMV disc: the engine answers "Disc menus don't respond while paused. Press Play
  first.", and that is said.
- **A still** (`stillHeld`) with no menu up: Play/Pause and Select on the timeline release it, as the site's Play button
  does. *Proposed: today the app asks for a pause there.* A scan does nothing. With a menu up, Play/Pause stays as it is
  today.

### 6.3 Skipping

- A tap moves 10 seconds from where the film is, the site's step. Taps add up: three quick ones go 30 seconds. The script
  counts from the target until the engine has arrived (the rule moved out of `SeekBar`), and has one seek on its way at a
  time, the newest target following it, because each seek reads the NAS. The site's arrow keys count from the last
  reported time, so there quick presses can lose each other; it can take the same model later.
- Targets are held between the start and the end, as `controller.seek` does. Skipping past the end ends the film.
- Where a playlist may only be entered at an item's start (`random_access_flag`), the engine lands there and the marker
  follows.

### 6.4 Scanning

- A hold sends `scan`, which starts at twice the speed. While the key stays down the script sends it again every
  2 seconds, and the engine doubles the speed: 2, 4, 8, 16, 32, no further. The rates are the engine's (trick-play spec).
  *Proposed: 2 s a step. Eight seconds of holding pass about a minute of film and reach 32 times.*
- **Letting go ends it**: Play when the film was playing, Pause when it was paused. Either goes on from the picture on
  screen. *Proposed: a scan that goes on after the key is up would need another key to end it, and this remote has none
  to spare.*
- There is no sound, and pictures come in turn, a few a second. The bar shows the speed beside the time. The engine calls
  its state `paused` during a scan; the screen does not.
- Near the end the engine stops scanning and plays the end; at the start it plays from 0. `scanRate` is then 0, and the
  key does nothing more until it is released and pressed again.
- **Only a scan that began is ended.** A BD-J title may take the key, or the disc refuse it. The script waits until the
  command has settled (`settled`) and looks at `scanRate`. When it is 0 it sends neither the next `scan` nor Play, which
  the title would hear as its Play key.

### 6.5 Scrubbing

- A horizontal swipe moves a second marker along the bar. The film plays on underneath and nothing is read for it. Over
  the marker stand its time and its chapter; there are no thumbnails.
- **Select or Play/Pause commits, with one seek.** Back gives it up. Lifting the finger does neither, as a long way takes
  several swipes. A marker left alone goes away, 5 seconds after the last touch, and the film has not moved. *Proposed:
  on a remote that is picked up by its touch surface, a seek has to be a click.* Play/Pause on a paused film commits and
  plays.
- A slow swipe across the whole surface moves about a twentieth of the film, a quick one up to a quarter. *Proposed, to
  be tuned on the television.*
- Left and Right move the marker by 10 seconds while a scrub is on, for the last stretch.
- Swift moves the marker at once. The words over it come from the script, asked at most ten times a second, and may
  trail a little.

### 6.6 Back

One thing at a time: a scrub, the panel, the bar, a pop-up the viewer opened. With none of those, Back asks, always:

```
Stop playing?
Starfall Wanderer
[ Stop ]   [ Keep playing ]
```

- Stop saves the place and returns to the title screen, as Back does today.
- *Proposed: Stop is in focus, Back a second time means Keep playing, and the film plays on meanwhile.* Leaving is then
  Back and Select, and a second Back undoes one pressed by mistake.
- In a disc's menu that is not a pop-up the viewer opened there is nothing of the viewer's to close, so Back asks there
  too. The question then takes the arrows and Select until it is answered.
- A film that ends, or fails, leaves by itself and takes the question with it.

## 7. What it looks like

The app's look, all from `Theme.swift` and `FocusLight.swift`: `glassStrong` grounds, `ice` words, `mist` for what is
secondary, `laser` for the played part, `track` for the rest, Instrument Sans at the sizes there are. Focus is the blue
light with a small lift (1.03), as in the sheet, but the timeline and the panel's rows do not lift: the timeline would
reach into the screen's margins, and a wide row's words would move sideways. No colour is added.

### 7.1 The bar

```
                          (the film)

Starfall Wanderer
Season 2, Episode 5: The Long Tunnel
‹ Chapter 4 ›
12:41  ━━━━━━━━━━━━━|━━━━━━━━━●──────|───────────|──────────  24:03
[ Pop-up menu ] [ Chapters ] [ Sound ] [ Subtitles ] [ Quality ] [ Top menu ]
```

- It stands at the bottom, on a fade from clear to `nightDeep`, inside the screen's margins. Notices ("The disc doesn't
  allow this here.") move above it; the wait ("Loading…") stands over the middle of the picture, a
  little higher with the bar up, beside the tabs with the panel up, and in the same corner with the question up.
- **The timeline** is one place for the focus and has it when the bar opens. Chapters are ticks on it. While scanning,
  the speed stands beside the time with the system's forward or backward symbol.
- **The chapter line** is where chapters are skipped: Up from the timeline, then Left and Right send `prevChapter` and
  `nextChapter`, and Select opens the Chapters tab. Previous goes to the chapter's own start when more than 3 seconds of
  it have played, the engine's rule. *Proposed: the owner named the row's buttons, so skipping is not two more of them.*
  Without chapters the line is not there.
- While paused the pause sign stands beside the time. With the bar closed it is in the middle, as today.
- **The Pop-up menu button** is there when the disc says it has one (`popupAvailable`). During a BD-J title the engine
  cannot tell, so the button is there and the program decides. *Proposed: a button that may do nothing is better than no
  way in.* Hold Select always sends the key under BD-J; on an HDMV disc with no pop-up menu at that moment it says
  "There is no pop-up menu here."
- **Top menu** is there when `indexTitles.hasTopMenu` is true, and calls the disc's menu at once, as the site's does.
- Choosing either closes the bar. Back closes the pop-up as it does today.

### 7.2 The panel

```
  Chapters   Sound   Subtitles   Quality
  ────────
    Chapter 3                                    8:12
  ✓ Chapter 4                                   12:05     <- in focus
    Chapter 5                                   16:40

                          (the film, its subtitles in sight)
```

- *Proposed: it comes down from the top*, the way of the swipe, over at most the upper half, so that subtitles stay in
  sight while they are being chosen. When it was opened from the bar, the bar stays below without the focus.
- Tabs are chosen by moving to them, as the app's others are. From a button the focus starts on the row in use; from a
  swipe, on the tabs, at Chapters.
- *Proposed: all four tabs and their four buttons are always there*, where the site hides a menu with one choice. Things
  that come and go between playlists move the others under the thumb, and a list of one still says what is playing.

| Tab | Rows | Select |
|---|---|---|
| Chapters | "Chapter 4", or its name, and its time; the one playing marked (`chapterAt`) | `seek` to its start; panel and bar close |
| Sound | `trackLabel`: "2. Japanese · TrueHD (multichannel)", with "core" where that is what plays | `selectAudio`; at a level, the level's audio is switched, as on the site |
| Subtitles | Off, then each PG track by `subtitleLabel` | `selectSubtitle` |
| Quality | `levelItemLabel`: "1080p · 10 Mbps", or why a level can't be had | section 7.3 |

- After a choice of sound, subtitles or quality the panel stays, the mark on the new row. *Proposed: a track is chosen by
  trying it.* The controller's "Audio: …" notice is not said while the panel is open.
- A tab with nothing in it says so: "No chapters here.", "No sound tracks here.". Subtitles without tracks has only Off.
- TextST subtitles are listed as not playable until text subtitles are built: the television does not draw them.

### 7.3 Quality while playing

As the site's menu: `pickAt` keeps the sound that plays, and `LevelSession.switchTo` asks the NAS for the level, sends
`setLevel` and gives the old viewing back. The engine goes on at the same time, paused if it was, with the disc's
program untouched, so the place is kept.

- While it changes, the wait says "Switching quality…", the site's words. A second pick waits for the first.
  Skips, scrubs, chapters and scans do nothing meanwhile, as the film has no place until the playlist is open again.
- A busy NAS leaves the level as it was and is said (`LevelState.notice`). A request that fails is "Couldn't switch
  quality: …", as `followAudio` says today. A switch that fails half way closes the disc, and the title screen says why.
- **Original in MPEG-2 or VC-1 cannot be chosen**: the app has no decoder for it, though the NAS may list it as
  available. The sheet has this rule (`pictureless` in `screens/preflight.ts`); the panel uses the same function, with
  the coding the launch knew. Likewise "can't play in this browser" reads "Not playable on Apple TV yet", as in the
  sheet.
- The choice lasts until the disc stops, as on the site.

### 7.4 Focus

- With nothing up, or a disc menu, the picture has the focus and every key goes to the script, as now. With the bar, the
  panel or the question up, the picture cannot be focused, and the controls have it. While a key is down or a finger
  scrubs, what has the focus keeps it, as the system may end a press whose view loses it.
- The timeline is a UIKit view, because it needs a key's press and release, and so is the chapter line. The timeline
  shares its key handling with the picture, so both send the same actions.
- Closing the panel returns the focus to the button of the tab it opened at, or to the picture with no bar up. When the
  thing in focus becomes unavailable the focus goes to the timeline, never to nothing.
- Back on the bar, the panel and the question is SwiftUI's exit command, as in the sheet; on the picture it stays a
  press.

### 7.5 Hiding

- *Proposed: the bar hides 5 seconds after the last key, touch or focus move.* The site's hides after 3. Swift runs the
  timer, since only Swift sees the focus move, and sends `hideControls`.
- It stays while the film is paused, scanning or loading, and while the panel is open: `mayHide` is the site's
  `controlsMayIdle`. The panel and the question do not hide by themselves. With VoiceOver on, nothing hides.
- A disc menu coming up closes the bar and the panel at once. A new playlist does not: their contents follow it.
- The system's screen saver is let in while paused, as now, with the bar up too. It stays out during a scan.

### 7.6 VoiceOver and Reduce Motion

- The timeline is an adjustable element named "Timeline", with the value "12 minutes 41 seconds of 24 minutes, Chapter 4";
  up and down on it skip 10 seconds. The chapter line is "Chapter 4", adjustable the same way.
- Buttons read as their labels. Rows read label, then detail; the one in use has the selected trait. A tab reads as a tab.
- The panel, the bar and the question are each announced as they come. A wait and a notice are read out.
- With Reduce Motion the bar and the panel appear without sliding, and nothing lifts.

## 8. What a disc allows

### 8.1 Masks

The site disables a masked control and says why in a tooltip. A television has no tooltip, and a disabled button takes
no focus. *Proposed:* a masked **button** is dimmed and passed over; a masked **row** is dimmed, passed over and gives "The
disc doesn't allow this here" as its detail; a masked **key** says so over the film, through `controller.allow`. The engine
checks every command again.

| Control | Operation |
|---|---|
| Skipping 10 s, scrubbing, a chapter in the list | `timeSearch` |
| Scanning forward / backward | `forwardPlay` / `backwardPlay` |
| Chapter line: next / previous | `skipToNextPoint` / `skipBackToPreviousPoint` |
| Play/Pause | `pauseOn`; `pauseOff`; `stillOff` in a still |
| Sound | `primaryAudioChange` (every row) |
| Subtitles | `pgChange` between tracks, `pgEnableDisable` for Off |
| Pop-up menu, Top menu | `popupOn`; `menuCall` |

With `timeSearch` masked the timeline is dimmed but can still have the focus: it is where Select pauses. A pause the
disc refuses still pauses, as today: the app holds the engine.

### 8.2 BD-J titles

- A title's key interest table can ask for Play, Pause, Next, Previous, Fast forward and Rewind
  (`2026-12-03-bdj-playback-keys-design.md`, and the trick-play spec for the last two). The engine gives those keys to
  the program first and acts itself only when nothing took them. The app does nothing for this but the check in section
  6.4. The mask the engine sends already leaves out what the title asked for, so those controls stay usable.
- Skipping 10 seconds and scrubbing are seeks, not keys. No program hears them as keys, and only `timeSearch` stops them.
- Whether a BD-J menu is up is whether the program has drawn anything (`bdjMenuVisible`). **A program that leaves
  something on the screen all through the film keeps the bar away**, and the arrows with it. This follows from the
  owner's rule. Whether discs do it can only be seen on discs (section 10).
- Today an arrow reaches a BD-J program even with nothing drawn. Now it is the player's then. A program that listens
  for arrows during the film without showing anything no longer hears them.

### 8.3 Other formats

The app opens Blu-rays only (`playableOnTv`). DVDs, HD DVDs, Video CDs and Super Audio CDs are listed as not playable
yet, and the Encodes library is not in the app. The controls read the snapshot and do not ask about the format, so those
formats come with their own steps. An encode's chapter names would show as they are.

## 9. Testing

- **Vitest, the site's:** each rule that moves out gets its own unit test; the component and E2E tests stay as they are.
- **Vitest, project `tvos`:**
  - `transport.test.ts`: the key map by state; a hold whose end comes after a menu opened; skips adding up with one seek
    on its way; the scan's steps, its end from playing and from paused, one that was refused, one Java took, one that
    reached the end; a scrub committed, given up and left alone; Back in its order, the question every time, both its
    answers, and no question while the disc is still opening.
  - `player-panel.test.ts`: the rows, marks and reasons, under masks, at a level, with no chapters, with one track, with
    Original in MPEG-2.
  - `playback.test.ts`, on the real engine and committed discs through `playHarness`: a skip and a chapter move the time;
    `disc-menu` for the pop-up by hold and by button, and Top menu; a quality change keeps the time and the pause and
    gives the old viewing back; a command during a hold; `disc-bdj-menu` for the bar staying away. The tests that open
    the pop-up with Select change to a hold, and those that stop with Back answer the question.
- **The contract:** `npm run tvos:states`, with new recorded states in `fixtures/player-states.ts`: the bar playing,
  paused, scrubbing, scanning and masked; the panel at each tab; the question.
- **Swift (`SeikouTests`):** a snapshot of each of those states; the swipe's direction, its distance to time, and
  movement ignored during a click; the hide timer with `mayHide` and VoiceOver; focus after a panel closes and after a
  button goes.
- **`SeikouRemoteTests`:** on states from a file, that taps, holds (`press(_:forDuration:)`) and Back send the right
  actions, and that every button and row is reached. `testEveryButtonReachesThePlayer` changes to the phases, and
  `RemoteTestCase.leave` and the disc menu test answer the question. These tests press the remote's buttons and do not
  swipe, so a swipe is tested only by calling its handler.
- **`sim-e2e.ts`:** on the twelve-second film: Select twice to pause, Left and Right once, then the panel, a chapter, Back
  until the question, Keep playing, and Back and Stop. The time on the bar shows the skips and the chapter; the NAS holds
  the place after. A third run has the remote's other tests that need a NAS, `ControlsRemoteTests` among them: the bar
  hiding, a scan, the panel's choices, a pop-up menu, and leaving the app.

CI runs the Vitest parts, as before.

## 10. Only the owner can check, on the television

- Whether swiping feels right: how far a swipe goes, and whether picking up the remote shows the bar too often.
- Whether 0.5 s, 2 s a step and 5 s are the right times.
- How long a skip takes over the NAS, how many pictures a second a scan shows, and how soon the bar comes after Select.
  The script has no JIT there; the simulator says nothing about it.
- The bar and the panel over an HDR film.
- Real BD-J discs: does one leave something drawn during the film (section 8.2), and do Fast forward and Pause behave
  where a program takes them?
- A quality change on a real disc, up and down.
- VoiceOver and Reduce Motion, switched on.

## 11. What changes elsewhere, and what is left to the builder

With the code: `tvos/README.md` (what it does, what is not built), the Apple TV entries of `docs/known-issues.md` and
`docs/roadmap.md`, this spec's row in `CLAUDE.md`, and a line in `CHANGELOG.md`. That line must say that Select no longer
opens the pop-up menu and that holding it does.

Left to the builder:

- The SwiftUI structure, sizes within the look, and transition timings.
- How the bar gets its fade over a bright picture, as long as the words stay readable.
- The curve from a swipe's speed to time, within section 6.5.
- The order of work, except that the site's rules move out first.

## 12. Calls made here

For the owner to check; each stands by itself.

1. In the question before stopping, Stop is in focus, Back means Keep playing, and the film plays on meanwhile.
2. While a disc is still opening, before anything plays, Back leaves without asking.
3. A hold is 0.5 seconds; a tap of Select, Left or Right acts on release.
4. A scan speeds up every 2 seconds while the key is held, and ends when it is let go.
5. A scrub is committed only by Select or Play/Pause. Lifting the finger does not seek, and a marker left alone is given
   up. The film plays on during it.
6. A slow swipe is about a twentieth of the film, a quick one up to a quarter.
7. Chapters are skipped on a line of their own above the timeline (Up, then Left and Right), not with extra buttons.
8. Select on the timeline plays or pauses.
9. With nothing up, a click on Down opens the panel, as the swipe does, and Up shows the bar.
10. Play/Pause shows the bar, and the bar stays while paused.
11. The bar hides after 5 seconds, where the site's takes 3.
12. The panel comes from the top, so that subtitles stay in sight.
13. All four tabs and buttons are always there, where the site hides a menu with nothing to choose.
14. The panel stays after a choice of sound, subtitles or quality, and closes after a chapter.
15. During a BD-J title the Pop-up menu button is always there, since the engine cannot tell whether the program has one.
16. A masked button is dimmed and passed over; a masked row says why; a masked key says so over the film.
17. Play/Pause releases a still when no menu is up, as on the site, where the app asks for a pause today.
18. A control used while the app holds the engine first asks the disc for a real pause; a disc that refuses plays on.
19. With nothing drawn, arrows no longer reach a BD-J program: they are the player's.
