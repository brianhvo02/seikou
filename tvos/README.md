# Seikō on Apple TV

The Apple TV app, in progress. SwiftUI draws the screens; the site's own TypeScript decides what they show.

## Layout

- `js/`: TypeScript that runs in the app's script engine: the contract (`view-state.ts`), the screens, and the player
  (`playback.ts`) on the app's natives (`engine-host.ts`), joined by `makeApp` (`app.ts`). `main.ts` is the script the
  app runs, `java.ts` the one it runs for a disc's Java menus, on a thread of its own. `shims.js` goes before each: the
  browser APIs a bare JavaScriptCore context lacks.
- `app/`: the Swift app. `Sources/ScriptHost.swift` runs the script, `Sources/Player/` is the native side of the player,
  and `Sources/Generated/` is written by a tool and committed. `Sources/Design/` is the look (`Theme`, the light that
  marks focus, pictures and their cache) and `Sources/Views/` the screens. Moving the focus sends the script no action
  and runs nothing in it for each move; what it may be asked for is the address of a picture not in the cache yet: a
  poster that comes on screen, and the large one once the focus has rested on its card.
- `tools/`: the folder's own tools.

## Building and running

You need Xcode with the tvOS simulator and `xcodegen` (`brew install xcodegen`). From the repository's root:

```sh
sh tvos/build-js.sh
(cd tvos/app && xcodegen generate)
xcodebuild -project tvos/app/Seikou.xcodeproj -scheme Seikou -sdk appletvsimulator -configuration Debug -derivedDataPath tvos/app/build/dd build
xcrun simctl boot "Apple TV 4K (4th generation)"
xcrun simctl install booted tvos/app/build/dd/Build/Products/Debug-appletvsimulator/Seikou.app
xcrun simctl launch --console booted dev.seikou.tv
```

The Xcode project is generated and not committed: run `xcodegen generate` again after adding a file. `build-js.sh` takes
the address pairing codes are looked up at from `VITE_RENDEZVOUS_URL`, as the site's build does, and uses the public
site's without it. A build for a television needs your team in `tvos/app/build/Team.xcconfig`, which is not committed:
`DEVELOPMENT_TEAM = <team id>`.

The console names each screen as it comes up (`screen library`). It never shows an address, a token or a pairing code.
End a running copy (`xcrun simctl terminate booted dev.seikou.tv`) before launching again.

### With a NAS

`tools/standin.ts` starts the browser tests' made-up NAS (`npm run server:build` first) and prints the launch arguments
that pair with it, the code good for one launch; the pairing stays until the app is removed. Stop it with Ctrl-C.

```sh
npx tsx tvos/tools/standin.ts
xcrun simctl launch --console booted dev.seikou.tv --nas http://127.0.0.1:4192/api/ --code <code>
```

Its titles have posters drawn by `tools/standin-posters.ts`, which the browser tests' own stand-in does not.

It uses the ports of the browser tests, so only one checkout can run either at a time. Its titles appear a few seconds
after it starts. Only a debug build reaches it, as only that allows plain HTTP, and only to the local network.

### With a state from a file

A debug build launched with `--state-file <path>` shows the view state in that JSON file and never starts the script, so
a screen can be looked at without a NAS; its pictures are drawn gradients. `tools/library-state.ts` prints the library as
the script would send it for any number of made-up titles (1,500 unless told). `--frames <path>` beside it writes a line a
second there: frames drawn, frames dropped singly, frames later than that, the longest, the app's memory, and how many
calls the script would have had. `tools/title-state.ts <case>` prints a title's screen the same way; without a case it
names those there are. `tools/player-state.ts sheet|player <case>` does so for the sheet before something plays and the
player's screen (words only: no picture comes without the script). `--sent <path>` adds each action chosen to that file. Do not commit any of them.

```sh
npx tsx tvos/tools/library-state.ts 1500 > /tmp/library.json
xcrun simctl launch --console booted dev.seikou.tv --state-file /tmp/library.json --frames /tmp/frames.txt
```

### Tests

`npx vitest run --project tvos` runs the script's tests, among them the built `main.js` in a bare context. One holds
`Theme.swift`'s colours to the dark values of `src/ui/tokens.css`. The Swift tests run in a simulator:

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

`LibraryTests` also scrolls 1,500 titles from end to end and prints what the frames and the memory did (`LIBRARY SCROLL`).

The scheme `SeikouRemoteTests` presses the remote's keys in the running app, on a state from a file. It is not part of the
tests above. The library's skip without `STATE_FILE`; a title's screen uses the states in `app/Tests/title-states.json`,
the sheet and the player those in `player-states.json`. The tests that go from the library to a title, play an episode,
go on where it stopped, use a disc's menu and leave the app run against `tools/standin.ts` with `TEST_RUNNER_NAS` and `TEST_RUNNER_CODE` set to
the address and the code that prints. `SHOTS` names a folder for screenshots, the frame counts and the actions sent (a
temporary folder without it):

```sh
TEST_RUNNER_STATE_FILE=/tmp/library.json TEST_RUNNER_SHOTS=/tmp/shots xcodebuild test -project tvos/app/Seikou.xcodeproj -scheme SeikouRemoteTests -destination 'platform=tvOS Simulator,name=Apple TV 4K (4th generation) (at 1080p)' -parallel-testing-enabled NO
```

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
