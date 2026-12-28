# Seikō on Apple TV

The Seikō player's library and playback as an Apple TV app: a viewer's part of the site, for discs on a NAS. SwiftUI
draws the screens, the site's own TypeScript decides what they show, and the picture and the sound go through the
system. It is a first stage, installed from Xcode on a developer's own Apple TV; there is no other way to get it.

## What it does

- **Pairs by code.** It opens at a field for the pairing code a NAS owner gives out, as the site's. Without a NAS there
  is nothing to use it for. The NAS is reached over HTTPS only: one on a tailnet needs Tailscale on the Apple TV.
- **The library.** Continue watching, then every series and film from A to Z with a letter rail. The top of the screen
  describes the poster in focus; left alone for 8 seconds it goes through titles not started, which Select opens.
- **Series and films.** Seasons, extras and related titles, editions, and a season's Episodes and Discs. The main button
  says what it does: resume, the next episode, or the first one.
- **Before it plays.** A sheet offers Resume and Start from beginning, and the quality levels the NAS can make, with the
  one that suits the connection picked. With nothing to ask, playing starts at once.
- **Playing.** Blu-rays with H.264 or HEVC video, PG subtitles, and the disc's own menus, HDMV and BD-J. The remote
  skips, scans and scrubs, and brings up a bar and a panel ([below](#the-remote-while-something-plays)). Leaving the app
  pauses, and it stays paused. Places are saved on the NAS and are the same as the site's. Interlaced H.264 (1080i, 480i,
  576i) is deinterlaced as on the site: live footage to a picture a field, film back to its own 24 a second, with the
  television asked for that rate. This has run in the simulator only, not yet on a television.
- **Sound.** 5.1 and 7.1 on a receiver or soundbar that takes them, TrueHD and DTS-HD decoded whole
  ([below](#sound)). Heard in 7.1 over HDMI to a receiver on 2026-12-27, where the route named its eight loudspeakers
  (left, right, LFE, centre, side left, side right, rear left, rear right). The video lagged there at
  first, and no longer does with the sound's per-sample loops in C (the owner's check the same day, the same disc).
- **Behind a disc's Java menu** the app shows the still picture the menu asks for, and plays the film in the part of the
  screen the menu gives it. This too waits for a look on a television.
- **A Blu-ray in MPEG-2 or VC-1** plays only at a level the NAS re-encodes, as the app has no decoder for those. DVDs,
  HD DVDs, Video CDs and Super Audio CDs are listed with "Not playable on Apple TV yet".
- **Settings** holds who the Apple TV is paired as, Unpair and the version.

### The remote while something plays

Nothing covers the film until the viewer asks for it. A menu of the disc has the arrows and Select to itself. Without
one they are the player's:

| | Over the film | On the bar's timeline |
|---|---|---|
| **Select** | shows the bar | plays or pauses |
| **Hold Select** | opens the disc's pop-up menu | the same |
| **Left, Right** | show the bar and skip 10 seconds | skip 10 seconds |
| **Hold Left, Right** | show the bar and scan | scan |
| **Up** | shows the bar | goes to the chapter's name |
| **Down** | opens the panel | goes to the buttons |
| **Swipe left, right** | shows the bar and scrubs | scrubs |
| **Swipe up, down** | shows the bar, opens the panel | moves the focus |
| **Play/Pause** | plays or pauses, and shows the bar | plays or pauses |
| **Back** | asks before it stops | closes the bar |

- **The bar** has the title and the episode, the chapter's name, the timeline with a tick for each chapter, and buttons:
  Pop-up menu (when the disc has one, and always while its Java runs), Chapters, Sound, Subtitles, Quality, and Top menu
  (when the disc has one). It hides 5 seconds after the last key, touch or move of the focus, and stays while the film is
  paused, scans or loads, and with VoiceOver on.
- **Skipping.** Quick taps add up. On the chapter's name, Left and Right skip a chapter and Select opens the list of
  them. A paused film stays paused.
- **Scanning.** A key held for half a second scans at twice the speed, and twice as fast again every 2 seconds, up to
  32 times. Letting go ends it.
- **Scrubbing.** A swipe moves a marker, with its time and chapter over it, while the film plays on. Select or Play/Pause
  goes there; Back gives it up, and so do 5 seconds in which it hasn't moved. Left and Right move it by 10 seconds.
- **The panel** comes from the top, with the tabs Chapters, Sound, Subtitles and Quality. A chapter closes it; after any
  other choice it stays. What can't be chosen is dimmed, passed over, and says why. Left and Right go from tab to tab.
- **Back** takes away one thing at a time: the marker, the panel, the bar, a pop-up menu the viewer opened. With none of
  those it asks "Stop playing?", with Stop in focus; Back again keeps playing. Before anything has played it leaves at once.
- **A disc can forbid** most of this. A key then says "The disc doesn't allow this here", and a button is dimmed. A pause
  it refuses still pauses, as the app then holds the film itself.

### Sound

The app decodes every sound track itself and hands the Apple TV PCM at 48 kHz.

- **Surround.** Where the route takes six or eight channels, and says for certain which loudspeaker each is for, a 5.1
  or 7.1 track plays with each channel from its own. A route it cannot place with certainty, AirPods and a television's
  own loudspeakers play stereo, folded down by the engine.
- **Lossless.** TrueHD and DTS-HD (Master Audio and High Resolution) are decoded whole on every route, a 96 or 192 kHz
  track too, resampled to 48 kHz. Where that fails, the core plays. The panel's Sound tab marks the playing track
  "lossless" or "core".
- **Not carried.** Dolby Atmos and DTS:X heights (the 5.1 or 7.1 channels under them play), and no bitstream is passed
  to the receiver: tvOS gives an app no way to. The Apple TV's "Change Format" setting is the system's, and the app does
  not read it.
- **What it costs.** The mix, the rate conversion and the other loops over every sample run in C
  (`app/Sources/Player/audio-kernels.c`), since the script runs without a JIT on the thread the video shares. The app
  logs `sound time:` 10 s into a disc's sound and again when the disc stops: the script thread's milliseconds in the
  decoders, the mix, the ring's write and the push, per second of sound. On a television, in 7.1 over HDMI
  (2026-12-27), the first line said 137.9 ms (decode 21.6, mix 4.4, write 1.8, push 110.1) and the second 23.5 (decode
  16.8, mix 3.5, write 1.1, push 2.1): the first line's push has the output's start in it, about a second once a disc
  (worked out from the two lines, not timed by itself).
- **A change of route** (a receiver switched off, AirPods put in) makes the output again and drops about a third of a
  second of sound. From more channels to fewer, the disc's sound is folded down to the new route. From fewer to more, it
  stays as it was: the new channels are used from the next disc opened.
- **An output that fails** in surround gives way to stereo, and a stereo one is tried again every second.
- **Each disc opened reads the route again**, which takes up to about a second on a route that cannot be placed.

How fast the decoders are on a television has not been measured with these built in; `tvos-spike`'s `--script audio`
measures it.

## What is not built

- Text subtitles: a disc's own (TextST, listed as not playable), uploads, fansubs and a viewer's own files, with their
  timing and size. PG subtitles are drawn.
- Slow motion, frame step, a disc's other angles and its second sound track. Pictures while scrubbing. A volume control:
  the television's remote has one.
- Holding a key to repeat it in a disc's menu, and telling the menu of a key's press and release apart.
- The system's own controls: Now Playing, the iPhone's lock screen, and Siri ("skip back 30 seconds").
- Disc preferences: a disc is told the player's defaults for language and country.
- The sounds of a disc's menus.
- A title list for a disc whose menus cannot run: it says so and goes back.
- What a disc's Java saves (its bookmarks and settings) lasts until the disc stops.
- Night mode.
- A switch to turn deinterlacing off, and anything on screen that says what it is doing.
- The clip region of a film that a Java menu places, which is the part of the picture it wants seen: the whole picture is
  fitted into the place. And a still behind a Java menu that takes more than 16 MB decoded, as one of 3840×2160 does:
  the menu shows without it.
- A disc's picture-in-picture window, 3D output and shaders.
- Library filters, the music shelf, the Encodes library, browsing by folder, choosing one copy of a disc held twice.
- Buffering first, the WebRTC route, and playing on into the next episode by itself.
- The owner's tools, which stay on the site.

[The known issues](../docs/known-issues.md#apple-tv-app-first-stage) say what is open in what is built, and
[the roadmap](../docs/roadmap.md) what comes next.

## Layout

- `js/`: TypeScript that runs in the app's script engine: the contract (`view-state.ts`), the screens, and the player
  (`playback.ts`) on the app's natives (`engine-host.ts`), joined by `makeApp` (`app.ts`). `main.ts` is the script the
  app runs, `java.ts` the one it runs for a disc's Java menus, on a thread of its own. `shims.js` goes before each: the
  browser APIs a bare JavaScriptCore context lacks.
- `build-audio.sh`: builds FFmpeg's sound decoders for the app ([below](#the-sound-decoders)).
- `NOTICE`: the files derived from others' code, which `npm run licence-check` reads.
- `app/`: the Swift app. `Sources/ScriptHost.swift` runs the script, `Sources/Player/` is the native side of the player,
  and `Sources/Generated/` is written by a tool and committed. What `js/deinterlace.ts` and the engine decide for
  interlaced video, `Player/Deinterlace.swift` carries out with the shaders in `Deinterlace.metal` (the measurements,
  and rows taken from two pictures) and `DeinterlaceBwdif.metal` (one field made whole; from FFmpeg). The still behind a
  disc's Java menu goes the same way: `js/stills.ts` passes on what the engine decides, and `Player/Still.swift` decodes
  the file, keeps the picture and shows it on a layer under the video's. `Sources/Design/`
  is the look (`Theme`, the light that marks focus, pictures and their cache) and `Sources/Views/` the screens. Moving
  the focus sends the script no action and runs nothing in it for each move; what it may be asked for is the address of
  a picture not in the cache yet: a poster that comes on screen, and the large one once the focus has rested on its
  card.
- `tools/`: the folder's own tools.

## Building and running

You need Xcode with the tvOS simulator, `xcodegen` (`brew install xcodegen`) and Xcode's Metal Toolchain, a component of
its own that compiles the deinterlacer's shaders into the app. Without it the build fails. Once:

```sh
xcodebuild -downloadComponent MetalToolchain
```

From the repository's root:

```sh
sh tvos/build-audio.sh
sh tvos/build-js.sh
(cd tvos/app && xcodegen generate)
xcodebuild -project tvos/app/Seikou.xcodeproj -scheme Seikou -sdk appletvsimulator -configuration Debug -derivedDataPath tvos/app/build/dd build
xcrun simctl boot "Apple TV 4K (4th generation)"
xcrun simctl install booted tvos/app/build/dd/Build/Products/Debug-appletvsimulator/Seikou.app
xcrun simctl launch --console booted dev.seikou.tv
```

The Xcode project is generated and not committed: run `xcodegen generate` again after adding a file, and after a pull
that changed `project.yml`. It needs the scripts to be there, so `build-js.sh` comes first in a new checkout; from then
on every build, Xcode's too, runs it again, so the app never carries an old script. It needs `npm install`; when the
scripts can't be bundled the build fails and says so.

`build-js.sh` takes the address pairing codes are looked up at from `VITE_RENDEZVOUS_URL`, as the site's build does, and
uses the public site's without it. As the build runs it, set the variable for `xcodebuild` too: scripts bundled for
another address beforehand are replaced.

The console names each screen as it comes up (`screen library`). It never shows an address, a token or a pairing code.
End a running copy (`xcrun simctl terminate booted dev.seikou.tv`) before launching again.

### The sound decoders

`build-audio.sh` builds FFmpeg's decoders as static libraries for the Apple TV and its simulator (arm64), from the tag,
the decoders and the patches `audio.wasm` is built from (`packages/engine/wasm/audio/`), and the app links them with the
engine's shim over them. It needs git and Xcode's command line tools. With nothing changed it does nothing and needs no
network; anything else it builds afresh from a new clone, so it needs the network the first time, after the tag, the
decoders, a patch, the tvOS target or the script itself changes, and when a library is missing. The proxy variables are
passed on. One build runs at a time: a second, such as Xcode's beside a terminal's, waits for it. With them TrueHD and DTS-HD are decoded whole, the core
taking over where that fails. A build without the libraries works and plays from `audio.wasm`, those two from their
cores. The app logs which it has (`sound decoders: …`).

`npm run tvos:audio-fixture` writes what `audio.wasm` decodes from the synthetic streams, which
`AudioFixtureTests.swift` holds the app's decoders to; run it after `audio.wasm` changes.

`npm run tvos:kernel-fixture` writes calls of the engine's script kernels and what they made, which
`AudioKernelTests.swift` holds the app's C loops to; run it after a change to `packages/engine/src/audio/kernels.ts`.

No free encoder makes DTS-HD Master Audio, so none of the repository's streams runs the lossless DTS decoder.
`bash scripts/fetch-dts-samples.sh` fetches three of FFmpeg's test streams (5.1 and 7.1 at 48 kHz, 7.1 at 96 kHz) into
`~/.cache/bluray-web/audio-samples` (`SEIKOU_AUDIO_SAMPLES` moves it), outside the repository. With them there,
`audio-samples.test.ts` checks that `audio.wasm` decodes their lossless part, `npm run tvos:audio-fixture` also writes
what it decodes beside them, and `AudioFixtureTests.swift` holds the app's decoders to that (in a simulator; a moved
cache is passed to the tests as `TEST_RUNNER_SEIKOU_AUDIO_SAMPLES`). All of these skip without the streams.

The build runs the script too, and only warns when it fails. Xcode has read its settings before the script runs, so
libraries that were built or changed during a build are taken in by the next one, and the build warns of that. Run the
script first in a new checkout, as above.

### On an Apple TV

The Apple TV must be paired with Xcode (Window, Devices and Simulators), and your team named in
`tvos/app/build/Team.xcconfig`, which is not committed: `DEVELOPMENT_TEAM = <team id>`. The developer account may be free or paid. What a free one
installs stops opening after 7 days, and a paid one's after a year; then it has to be installed again. The pairing
should be kept; that has not been checked yet.

```sh
sh tvos/build-audio.sh
sh tvos/build-js.sh
(cd tvos/app && xcodegen generate)
xcodebuild -project tvos/app/Seikou.xcodeproj -scheme Seikou -destination 'generic/platform=tvOS' -configuration Release -derivedDataPath tvos/app/build/ddr -allowProvisioningUpdates build
xcrun devicectl device install app --device "<the Apple TV's name>" tvos/app/build/ddr/Build/Products/Release-appletvos/Seikou.app
```

`python3 tvos/tools/fixed-run.py --device "<name>" <log file>` launches the installed app there, keeps its console in the
file and prints when each screen came up. It presses no keys: someone holds the remote.

The app carries the BD-J class library (`packages/bdj-classlib`, GPLv2 with the Classpath Exception) for a developer's
own device. It is not to be given to anyone else like that. The LGPL 2.1's text isn't in the app either, which
[anyone given a copy would need](../docs/known-issues.md#apple-tv-app-first-stage).

`sh tvos/tools/sound-loops-bench.sh` times the script's part of the sound (the rate converter, the mix, the ring's write
and the push) over the engine's own functions in JavaScriptCore's shell with its JIT off. It times the script kernels; the Swift test
`AudioKernelTests` prints what the app's C loops cost.

### With a NAS

`tools/standin.ts` starts the browser tests' made-up NAS (`npm run server:build` first) and prints the launch arguments
that pair with it, the code good for one launch; the pairing stays until the app is removed. Stop it with Ctrl-C.

```sh
npx tsx tvos/tools/standin.ts
xcrun simctl launch --console booted dev.seikou.tv --nas http://127.0.0.1:4192/api/ --code <code>
```

Its titles have posters drawn by `tools/standin-posters.ts`, which the browser tests' own stand-in does not. It also
holds one title more than theirs, Amber Signal, with two sounds, two subtitles and quality levels for the panel, and two
interlaced discs of 40 seconds under Willow Gate Dawn: Vol.1 is live video, Vol.2 film in 3:2 pulldown.
`tools/interlaced-discs.ts` makes them from the clips of `fixtures/synthetic/disc-interlaced`, because the app can't open
that disc as it is: it has no program, and its playlists last four seconds.

It uses the ports of the browser tests, so only one checkout can run either at a time. Its titles appear a few seconds
after it starts. Only a debug build takes `--nas` and `--code`, and only it reaches the stand-in, as only that allows plain HTTP, and
only to the local network.

### With a state from a file

A debug build launched with `--state-file <path>` shows the view state in that JSON file and never starts the script, so
a screen can be looked at without a NAS; its pictures are drawn gradients. `tools/library-state.ts` prints the library as
the script would send it for any number of made-up titles (1,500 unless told). `--frames <path>` beside it writes a line a
second there: frames drawn, frames dropped singly, frames later than that, the longest, the app's memory, and how many
calls the script would have had. `tools/title-state.ts <case>` prints a title's screen the same way; without a case it
names those there are. `tools/player-state.ts sheet|player <case>` does so for the sheet before something plays and the
player's screen (words only: no picture comes without the script). `--sent <path>` adds each action chosen to that file.
Do not commit any of them.

```sh
npx tsx tvos/tools/library-state.ts 1500 > /tmp/library.json
xcrun simctl launch --console booted dev.seikou.tv --state-file /tmp/library.json --frames /tmp/frames.txt
```

### End to end

```sh
npx tsx tvos/tools/sim-e2e.ts [folder for the screenshots and logs]
```

One command for the whole path in the simulator "Apple TV 4K (4th generation) (at 1080p)": it builds the NAS server, the
scripts and the app, starts the stand-in, **removes the app from that simulator with its pairing**, and has the remote's
keys pressed. The first run types a wrong code and then a real one on the system's keyboard, plays an episode, uses the
player's bar, panel and question on a disc, and comes back to the title; the second starts the app again, is offered
Resume, and plays on. After each it checks the screens the app logged and the places the NAS holds, and that the app
wrote neither the code nor a token to its log. A third run has the other remote tests that need a NAS (`NAS_TESTS` in
the script), among them the controls on films that play (`ControlsRemoteTests`) and the two interlaced discs
(`DeinterlaceRemoteTests`): they look for combs in the picture while it plays, after a pause, a skip and a return from
Home, and the script checks that the app's log names live video and film as what they are (`deinterlace: video, top
field first`). It takes over ten minutes, needs
ffmpeg and the stand-in's ports (4191, 4192 and UDP 47990) free, and leaves the scripts built for the public site again.

### Tests

`npx vitest run --project tvos` runs the script's tests, among them the built `main.js` in a bare context. One holds
`Theme.swift`'s colours to the dark values of `src/ui/tokens.css`. The player's controls are in `transport.test.ts` (what
each key means, skips, scans and scrubs, on a made-up player), `player-bar.test.ts` and `player-panel.test.ts` (what the
bar and the panel hold), and `playback.test.ts` (all of it on the real engine and the repository's discs). The Swift
tests run in a simulator:

```sh
xcodebuild test -project tvos/app/Seikou.xcodeproj -scheme Seikou -destination 'platform=tvOS Simulator,name=Apple TV 4K (4th generation) (at 1080p)' -parallel-testing-enabled NO
```

`SnapshotTests` draws screens at 1920×1080 and compares them with the pictures in `app/Tests/Snapshots/`, which were
recorded on that simulator with tvOS 27.2; another system version may draw text a little differently. They hold made-up
names and drawn pictures only. After a change that is meant to show, record them again, look at each, and commit them:

```sh
TEST_RUNNER_SNAPSHOT_RECORD=1 xcodebuild test -project tvos/app/Seikou.xcodeproj -scheme Seikou -destination 'platform=tvOS Simulator,name=Apple TV 4K (4th generation) (at 1080p)' -parallel-testing-enabled NO -only-testing:SeikouTests/SnapshotTests
```

A new one is a test calling `Snapshot.assert(view, named:)`, recorded the same way. A picture that fails is written
beside the test's temporary files, and the failure names it.

`Snapshot.assert(…, focused: true)` draws a view in the key window, with the focus where the screen puts it; that needs a
test that is not `async`, as the screen's own tasks would otherwise wait for it to end.

`RemoteReaderTests` has what a press, a hold and a swipe tell the script, `PlayerBarTests` and `PlayerPanelTests` the bar,
the panel and the question: their pictures, their focus, the hiding and VoiceOver's words. No test swipes on a remote:
the swipes are tested by handing their movements to the code that reads them.

`DeinterlaceMeasureTests` and `DeinterlaceDrawTests` hold the shaders to the counts and pictures of the engine's own CPU
versions, number for number, on made frames in `app/Tests/deinterlace-fixture.{json,bin}`; after a change to those
versions, `npm run tvos:deinterlace-fixture` writes them again (`-- --check` only compares). The tests that decode real
interlaced units skip without a file of them, which is not committed:

```sh
npx tsx tvos/tools/interlaced-units.ts 00000 /tmp/interlaced-units.bin
TEST_RUNNER_INTERLACED_UNITS=/tmp/interlaced-units.bin xcodebuild test -project tvos/app/Seikou.xcodeproj -scheme Seikou -destination 'platform=tvOS Simulator,name=Apple TV 4K (4th generation) (at 1080p)' -parallel-testing-enabled NO
```

`LibraryTests` also scrolls 1,500 titles from end to end and prints what the frames and the memory did (`LIBRARY SCROLL`).

The scheme `SeikouRemoteTests` presses the remote's keys in the running app, on a state from a file. It is not part of
the tests above. The library's skip without `STATE_FILE`; a title's screen uses the states in
`app/Tests/title-states.json`, the sheet and the player those in `player-states.json`. A test that writes the state file
again (`RemoteTestCase.write`) has the running app go on to that state, in the middle of a press too. The tests that go
from the library to a title, play an episode, go on where it stopped, use a disc's menu and leave the app, and those of
`ControlsRemoteTests`, run against `tools/standin.ts` with `TEST_RUNNER_NAS` and `TEST_RUNNER_CODE` set to the address
and the code that prints. `EndToEndRemoteTests` are skipped here: `sim-e2e.ts` runs them. `SHOTS` names a folder for
screenshots, the frame counts and the actions sent (a temporary folder without it). The simulator's own H.264 decoder
shows the stand-in's 1080p level in wrong colours, which the Mac's decoder does not: the tests look at what the player
says, not at the picture:

```sh
TEST_RUNNER_STATE_FILE=/tmp/library.json TEST_RUNNER_SHOTS=/tmp/shots xcodebuild test -project tvos/app/Seikou.xcodeproj -scheme SeikouRemoteTests -destination 'platform=tvOS Simulator,name=Apple TV 4K (4th generation) (at 1080p)' -parallel-testing-enabled NO
```

### What only a television can show

The simulator has a JIT, no touch surface and no HDR, so these wait for someone with the remote in hand:

- **Swiping.** How far a slow and a quick swipe go; whether 40 points is too little movement to count as a swipe; whether
  the first swipe goes on moving the marker once the bar has come up; what a diagonal swipe does; whether picking the
  remote up shows the bar too often; whether a resting thumb keeps the bar up, or the bar hides under it.
- **Times.** Whether half a second for a hold, 2 seconds a scan step and 5 seconds until the bar hides are right.
- **Speed.** How soon the bar comes after Select, how long a skip takes over the NAS, how many pictures a second a scan
  shows, and how a list of 50 chapters or more scrolls while the film plays.
- **Focus.** Which button Down reaches first from the timeline; Back while Right is held there; whether one Back ever
  counts twice as the question comes up; what a double Select on Stop does on the screen behind.
- **Looks.** The bar and the panel over an HDR film; dimmed names and "Loading…" over a bright one.
- **Real discs.** Whether a Java program leaves something drawn during the film, which keeps the bar away; how Fast
  forward and Pause behave where a program takes them; a quality change, up and down.
- **Interlaced video.** Whether combs are gone, film pans smoothly and the television changes its mode as asked: the list
  is in [the known issues](../docs/known-issues.md#apple-tv-app-first-stage).
- **The still behind a Java menu**, and the film in the menu's window: that list is there too.
- **VoiceOver**, by ear, the question before stopping included, and Reduce Motion, both switched on.
- **Surround and lossless sound**, which need the receiver (heard in 7.1 over HDMI on 2026-12-27, with no lag; the rest
  is unchecked):
  - the log says `sound decoders: native`: a build that says `sound decoders: audio.wasm (cores)` has no native decoders
    (run `sh tvos/build-audio.sh`, then build again);
  - each loudspeaker plays its own channel on a 5.1 and a 7.1 disc, the subwoofer included;
  - a TrueHD and a DTS-HD Master Audio disc show "lossless" in the panel and sound clean, in step with the picture;
  - with the receiver switched off mid-film the sound carries on from the television; switched on, surround comes after
    opening the disc again;
  - AirPods play stereo, in step, the panel still saying "lossless";
  - the sound goes on when the television switches to HDR or to a film's frame rate;
  - with "Change Format" on in the Apple TV's settings it still plays.

## Fonts

`app/Resources/Fonts/InstrumentSans[wdth,wght].ttf` is [Instrument Sans](https://github.com/Instrument/instrument-sans),
the site's face, under the SIL Open Font License 1.1 (`InstrumentSans-OFL.txt` beside it, copied into the app with it).
Both files are as published in [google/fonts](https://github.com/google/fonts/tree/main/ofl/instrumentsans), the source
of the web build the site ships. Japanese is set in the system's face.

## The contract

A **view state** is plain JSON saying what a screen shows, with strings already worded and lists already ordered; its
`screen` property names the screen. An **action** goes back to say what the viewer did, named by its `do` property. Both
are typed once, in `js/view-state.ts`.

Both sides are tested on the samples in `js/fixtures/view-states.ts`, which the same tool writes to
`app/Tests/view-states.json` for the Swift tests. A new property needs a value there.

The Swift `Codable` types in `app/Sources/Generated/ViewState.swift` are generated from that file and must not be edited.
After changing the contract, run:

```sh
npm run devsite:install   # once: the generator reads the contract with the TypeScript installed there
npm run tvos:states
```

`npm run tvos:states -- --check` writes nothing and fails when a written file is out of date; the unit tests run it
(`npx vitest run --project tvos`).

`npx tsx tvos/tools/make-icons.ts` draws the icon and the top shelf pictures (`tvos/app/Assets.xcassets`) from the
site's logo, `public/favicon.svg`, with installed Google Chrome. Run it after the logo changes and commit what it
writes.
